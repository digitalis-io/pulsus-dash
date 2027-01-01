/**
 * The backtest's fetch (#578 §4.1; T16 §4.5, ALR-011): the window is cut into chunks of one length
 * (`POST …/alerting/backtest`; `chunksOf`, #814), at most 3 in flight, joined by series key on one
 * index (in SharedArrayBuffers on a cross-origin-isolated page, #673 §4.1); a
 * change condition fetches the same chunks again with `pastMs = over`. The context
 * (`POST …/alerting/backtest/context`) routes the joined series and reads the incident history.
 * The simulation and the figures run per rule change in the simulation engine (`sim/pool.ts`: the
 * main thread for small data, else shard workers) over the data prepared once.
 *
 * A draft reads on the epoch grid; a saved rule (`ruleUid`) on its evaluator's offset grid. The
 * client never needs the offset: chunks are cut by time, and the server answers each on the grid.
 * A chunk with no tick of the grid answers `{ticks: 0}`, a no-op in the join; when every chunk
 * does, the backtest is `noData`.
 */
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Api } from '../api/Api';
import {
  isApiError,
  type BacktestChunk,
  type BacktestChunkRequest,
  type BacktestContext,
  type PreviewDraft,
} from '../api/types';
import { useApi } from '../app/providers';
import { canonicalJson } from '../boards/spec';
import { zeroWithoutLines } from '../data/logCount';
import { checkDraft, specFromDraft, type RuleDraft } from './draft';
import type { Figures, FiguresContext } from './core/figures';
import { longestTicks } from './core/burn';
import { CoreError, fromSpec } from './core/rule';
import type { BacktestData, BacktestSeries } from './core/simulate';
import type { CoreRule } from './core/types';
import { createSimEngine, type SimEngine, type SimEnv } from './sim/pool';
import { ruleKey, type SimResult } from './sim/types';
import {
  aborted,
  chunksOf,
  differs,
  inSlot,
  inTime,
  isLong,
  MAX_IN_FLIGHT,
  probeOf,
  ReadProgress,
  type BacktestWindow,
  type Chunk,
  type Progress,
  type ReadCounts,
} from './backtestReads';
import { sha256Hex } from './links/sha256';
import { durationMs, previewDraft } from './preview';
import { ta } from './t';

export { chunksOf, type BacktestWindow, type Progress } from './backtestReads';

/** The most ticks of an SLO burn rule's lead (#684 §4.4): outside `MAX_TICKS`. */
export const MAX_LEAD_TICKS = 10_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The leads an SLO burn rule reads, so that most window edits need no new read. */
export const LEAD_RUNGS_MS: readonly number[] = [
  HOUR_MS,
  6 * HOUR_MS,
  DAY_MS,
  3 * DAY_MS,
  7 * DAY_MS,
];
/** How long the lead waits for a window edit to settle before a longer read. */
export const LEAD_DEBOUNCE_MS = 400;

/**
 * The lead an SLO burn rule whose longest window is `longestMs` reads (#684 §4.4): the smallest
 * rung of `LEAD_RUNGS_MS` at or above it of at most `MAX_LEAD_TICKS` ticks, else the longest
 * window exactly (validation keeps it within `MAX_LEAD_TICKS` ticks); 0 for none.
 */
export function leadNeedMs(longestMs: number, intervalMs: number): number {
  if (longestMs <= 0) return 0;
  for (const r of LEAD_RUNGS_MS) {
    if (r >= longestMs && Math.ceil(r / intervalMs) <= MAX_LEAD_TICKS) return r;
  }
  return longestMs;
}

/** The most ticks a backtest window has. */
export const MAX_TICKS = 50_000;
/** The most series a backtest keeps. */
export const MAX_SERIES = 500;
/** The longest wait before a chunk's one retry after 429. */
const MAX_RETRY_WAIT_MS = 5_000;
/** How long an answer stays fresh. */
const STALE_MS = 5 * 60_000;

/** The window's tick count bound: ceil((to − from + 1) / interval). */
export function tickCount(w: BacktestWindow, intervalMs: number): number {
  return Math.ceil((w.toMs - w.fromMs + 1) / intervalMs);
}

const hasTicks = (a: BacktestChunk | undefined): a is Exclude<BacktestChunk, { ticks: 0 }> =>
  a !== undefined && !('ticks' in a);

/**
 * The points of `a` in `keep` (null: none): a chunk's pad, and what the newest reads after the
 * window, are dropped.
 */
function keptGrid(
  a: Exclude<BacktestChunk, { ticks: 0 }>,
  keep: BacktestWindow | undefined,
): { readonly startMs: number; readonly endMs: number } | null {
  if (keep === undefined) return a;
  const step = a.stepMs;
  const startMs = a.startMs + Math.max(0, Math.ceil((keep.fromMs - a.startMs) / step)) * step;
  const endMs = a.endMs - Math.max(0, Math.ceil((a.endMs - keep.toMs) / step)) * step;
  return startMs > endMs ? null : { startMs, endMs };
}

/** Whether the page is cross-origin isolated: SharedArrayBuffer is available to share. */
function isolated(): boolean {
  return (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
}

/**
 * n NaNs: in a SharedArrayBuffer when `shared` (the shard workers read it in place, #673 §4.1),
 * else in an ArrayBuffer (copied to each worker).
 */
function nanArray(n: number, shared: boolean): Float64Array {
  const bytes = n * Float64Array.BYTES_PER_ELEMENT;
  return new Float64Array(shared ? new SharedArrayBuffer(bytes) : new ArrayBuffer(bytes)).fill(NaN);
}

/**
 * The chunks' answers joined (in chunk order, undefined = not yet answered): `startMs` is the
 * first non-empty chunk's start, a point's index (t − startMs) / interval; series by key in
 * first-seen order, at most `cap` (more → truncated), each a NaN-filled array of every tick, in
 * SharedArrayBuffers when `shared` (a cross-origin-isolated page). `keep`: per chunk the part of
 * its answer that is joined (absent: all of it).
 */
export function joinChunks(
  answers: readonly (BacktestChunk | undefined)[],
  intervalMs: number,
  cap: number = MAX_SERIES,
  shared: boolean = isolated(),
  keep: readonly BacktestWindow[] = [],
): BacktestData | 'noData' {
  const ranges = answers.flatMap((a, k) => {
    if (!hasTicks(a)) return [];
    const g = keptGrid(a, keep[k]);
    return g === null ? [] : [{ a, g }];
  });
  const first = ranges[0];
  const last = ranges.at(-1);
  if (first === undefined || last === undefined) return 'noData';
  const { startMs } = first.g;
  const n = Math.round((last.g.endMs - startMs) / intervalMs) + 1;
  const byKey = new Map<
    string,
    { labels: Readonly<Record<string, string>>; values: Float64Array }
  >();
  let truncated = false;
  for (const { a, g } of ranges) {
    if (a.completeness.truncated) truncated = true;
    for (const s of a.series) {
      let e = byKey.get(s.key);
      for (let j = 0; j < s.timestamps.length; j++) {
        const t = s.timestamps[j] ?? NaN;
        const v = s.values[j] ?? NaN;
        if (Number.isNaN(v) || !(t >= g.startMs && t <= g.endMs)) continue;
        if (e === undefined) {
          // Its first point in the window: a series with none takes no place.
          if (byKey.size >= cap) {
            truncated = true;
            break;
          }
          e = { labels: s.labels, values: nanArray(n, shared) };
          byKey.set(s.key, e);
        }
        e.values[Math.round((t - startMs) / intervalMs)] = v;
      }
    }
  }
  const series: BacktestSeries[] = [...byKey].map(([key, e]) => ({
    key,
    labels: e.labels,
    values: e.values,
    past: null,
  }));
  return { startMs, stepMs: intervalMs, n, series, truncated };
}

/**
 * `d` with each series' past: the past read's series of the same key, at the same index (its grid
 * is d's shifted back by pastMs); NaN where it has none. `truncated` when either read was: a series
 * whose past was cut never changes, so its firings are missing.
 */
export function withPast(
  d: BacktestData,
  past: BacktestData | 'noData',
  pastMs: number,
): BacktestData {
  const byKey = new Map(past === 'noData' ? [] : past.series.map((s) => [s.key, s.values]));
  const off = past === 'noData' ? 0 : Math.round((past.startMs + pastMs - d.startMs) / d.stepMs);
  return {
    ...d,
    series: d.series.map((s) => {
      const p = nanArray(d.n, isolated());
      const v = byKey.get(s.key);
      if (v !== undefined) {
        for (let i = 0; i < d.n; i++) {
          const j = i - off;
          if (j >= 0 && j < v.length) p[i] = v[j] ?? NaN;
        }
      }
      return { ...s, past: p };
    }),
    truncated: d.truncated || (past !== 'noData' && past.truncated),
  };
}

/**
 * `d` (the window's join) with the lead read before it (`lead`, over [fromMs − leadMs, fromMs − 1])
 * joined in front (#684 §4.4): every tick of the grid from the first at or after fromMs − leadMs,
 * `lead` of them before d's first; each of d's series' lead is the lead read's series of the same
 * key (NaN where it has none), and a series only the lead read has is dropped. In
 * SharedArrayBuffers when `shared`, as `joinChunks`.
 */
export function joinLead(
  d: BacktestData,
  lead: BacktestData | 'noData',
  fromMs: number,
  leadMs: number,
  shared: boolean = isolated(),
): BacktestData {
  const step = d.stepMs;
  const k = Math.floor((d.startMs - (fromMs - leadMs)) / step);
  const n = k + d.n;
  const startMs = d.startMs - k * step;
  const byKey = new Map(lead === 'noData' ? [] : lead.series.map((s) => [s.key, s.values]));
  const off = lead === 'noData' ? 0 : Math.round((lead.startMs - startMs) / step);
  return {
    startMs,
    stepMs: step,
    n,
    lead: k,
    series: d.series.map((s) => {
      const v = nanArray(n, shared);
      const l = byKey.get(s.key);
      if (l !== undefined) {
        for (let j = 0; j < l.length; j++) {
          const i = j + off;
          if (i >= 0 && i < k) v[i] = l[j] ?? NaN;
        }
      }
      v.set(s.values, k);
      return { ...s, values: v };
    }),
    truncated: d.truncated || (lead !== 'noData' && lead.truncated),
  };
}

/** What a backtest fetches. */
export interface BacktestQuery {
  readonly draft: PreviewDraft;
  readonly ownerTeam: string;
  readonly ruleUid: string | null;
  readonly window: BacktestWindow;
  readonly intervalMs: number;
  readonly pastMs?: number;
  /** The window whose level the reads have (a lead's): by default `window`. */
  readonly levelOf?: BacktestWindow;
}

/** The wait before a 429's retry: Retry-After (seconds), at most 5 s. */
function retryWaitMs(e: unknown): number {
  const after = isApiError(e) ? Number(e.detail.hint?.['retryAfter']) : NaN;
  return Number.isFinite(after) && after >= 0
    ? Math.min(after * 1_000, MAX_RETRY_WAIT_MS)
    : MAX_RETRY_WAIT_MS;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(aborted());
      return;
    }
    const id = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(id);
        reject(aborted());
      },
      { once: true },
    );
  });
}

const bodyOf = (q: BacktestQuery, from: number, to: number): BacktestChunkRequest => ({
  draft: q.draft,
  ownerTeam: q.ownerTeam,
  from,
  to,
  ...(q.ruleUid === null ? {} : { ruleUid: q.ruleUid }),
  ...(q.pastMs === undefined ? {} : { pastMs: q.pastMs }),
});

/** The one short read `q`'s data is compared with (`probeOf`), refused or failed as it comes. */
async function fetchProbe(
  api: Api,
  q: BacktestQuery,
  signal: AbortSignal,
): Promise<BacktestData | 'noData'> {
  const { fromMs, toMs } = q.window;
  const a = await inSlot(api, signal, () =>
    inTime(signal, (s) => api.backtestChunk(bodyOf(q, fromMs, toMs), s)),
  );
  return joinChunks([a], q.intervalMs, MAX_SERIES, false);
}

/**
 * Fetches and joins every chunk of `q`: at most 3 in flight, with the page's other backtest reads
 * (`inSlot`). A request is sent again once, in its slot: a 429 after min(Retry-After, 5 s), one that
 * timed out (10 s here or a 504, `inTime`) at once. Any other error, or the second, fails the
 * backtest and aborts the chunks in flight, as an abort of `signal` does. Nothing is given before
 * the last chunk: a count over a part of the window would look final (#814); `onCount` hears how
 * many are answered. `held` keeps the answers by their `askFromMs`: a call that finds some there
 * asks only for the others (Retry).
 */
export async function fetchBacktest(
  api: Api,
  q: BacktestQuery,
  signal?: AbortSignal,
  held: Map<number, BacktestChunk> = new Map(),
  onCount?: (c: ReadCounts) => void,
): Promise<BacktestData | 'noData'> {
  if (tickCount(q.window, q.intervalMs) > MAX_TICKS) {
    throw new RangeError('backtest: too many ticks');
  }
  if (signal?.aborted === true) throw aborted();
  const chunks = chunksOf(q.window, q.intervalMs, q.levelOf);
  const missing = chunks.filter((c) => !held.has(c.askFromMs));
  const count = (): void => {
    onCount?.({ done: held.size, total: chunks.length });
  };
  count();
  const inner = new AbortController();
  const onAbort = (): void => {
    inner.abort();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const one = async (c: Chunk): Promise<BacktestChunk> => {
    const body = bodyOf(q, c.askFromMs, c.askToMs);
    const send = () => inTime(inner.signal, (s) => api.backtestChunk(body, s));
    try {
      return await send();
    } catch (e) {
      if (isApiError(e, 'busy')) await sleep(retryWaitMs(e), inner.signal);
      else if (!isApiError(e, 'timeout')) throw e;
      return send();
    }
  };
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < missing.length && !inner.signal.aborted) {
      const c = missing[next++];
      if (c === undefined) return;
      const a = await inSlot(api, inner.signal, () => one(c));
      held.set(c.askFromMs, a);
      count();
    }
  };
  try {
    const workers = Array.from({ length: Math.min(MAX_IN_FLIGHT, missing.length) }, worker);
    try {
      await Promise.all(workers);
    } catch (e) {
      inner.abort();
      await Promise.allSettled(workers);
      throw e;
    }
    if (inner.signal.aborted) throw aborted();
    // The past's answers are on the grid shifted back.
    const back = q.pastMs ?? 0;
    const keep = chunks.map((c) => ({ fromMs: c.fromMs - back, toMs: c.toMs - back }));
    const answers = chunks.map((c) => held.get(c.askFromMs));
    const d = joinChunks(answers, q.intervalMs, MAX_SERIES, isolated(), keep);
    return d !== 'noData' && countsLines(q.draft, answers) ? { ...d, counts: true } : d;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Whether the query, as it was planned, counts log lines so that no sample is certainly 0 (T16-003). */
function countsLines(
  draft: PreviewDraft,
  answers: readonly (BacktestChunk | undefined)[],
): boolean {
  if (!draft.queries.some((q) => q.lang === 'logql')) return false;
  const a = answers.find(hasTicks);
  return a !== undefined && zeroWithoutLines(a.planned.query);
}

/** The context request's series: every joined series' labels in order, then `{}`. */
export function contextSeries(d: BacktestData): Readonly<Record<string, string>>[] {
  return [...d.series.map((s) => s.labels), {}];
}

/** What the context depends on. */
export interface ContextInputs {
  readonly binding: string;
  readonly ownerTeam: string;
  readonly ruleUid: string | null;
  readonly window: BacktestWindow;
  readonly title: string;
  readonly severity: string;
  /** The rule's labels. */
  readonly labels: Readonly<Record<string, string>>;
  /** `contextSeries` of the joined data. */
  readonly series: readonly Readonly<Record<string, string>>[];
}

const hash = (v: unknown): string => sha256Hex(new TextEncoder().encode(canonicalJson(v)));

/**
 * The context's query key: every input it depends on; the rule labels and the series' full label
 * sets (in order) by their SHA-256.
 */
export function contextKey(i: ContextInputs): readonly unknown[] {
  return [
    'backtestContext',
    i.binding,
    i.ownerTeam,
    i.ruleUid,
    i.window.fromMs,
    i.window.toMs,
    i.title,
    i.severity,
    hash(i.labels),
    hash(i.series),
  ];
}

export interface BacktestContextRun {
  /** This key's answer; null before it, after a failure, or when nothing is asked. */
  readonly data: BacktestContext | null;
  readonly error: unknown;
  /** Asked and not yet answered. */
  readonly pending: boolean;
}

/** The backtest's context for `i` (null: nothing to ask yet). */
export function useBacktestContext(i: ContextInputs | null): BacktestContextRun {
  const api = useApi();
  const key = useMemo(() => (i === null ? ['backtestContext', null] : contextKey(i)), [i]);
  const q = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => {
      if (i === null) throw new Error('backtest context: no inputs');
      return api.backtestContext(
        {
          ownerTeam: i.ownerTeam,
          title: i.title,
          severity: i.severity,
          ...(Object.keys(i.labels).length === 0 ? {} : { labels: i.labels }),
          series: i.series.map((labels) => ({ labels })),
          from: i.window.fromMs,
          to: i.window.toMs,
        },
        signal,
      );
    },
    enabled: i !== null,
    retry: false,
    staleTime: STALE_MS,
  });
  return {
    data: q.error === null ? (q.data ?? null) : null,
    error: q.error,
    pending: i !== null && q.isPending,
  };
}

/** A lead time: "45s", "4m", "2h 5m", "3d". */
export function leadText(ms: number): string {
  const s = Math.round(Math.abs(ms) / 1_000);
  const sign = ms < 0 ? '−' : '';
  if (s < 60) return `${sign}${String(s)}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${sign}${String(m)}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${sign}${String(h)}h${m % 60 === 0 ? '' : ` ${String(m % 60)}m`}`;
  return `${sign}${String(Math.round(h / 24))}d`;
}

/** A backtest's state. */
export type BacktestStatus =
  | 'idle'
  | 'loading'
  | 'tooManyTicks'
  | 'noData'
  | 'error'
  | 'contextLoading'
  | 'contextError'
  | 'ready';

/** Why a draft has no core rule: its condition is incomplete, or the core cannot simulate it. */
export type RuleProblem = 'invalid' | 'unsupported';

/**
 * Whether the data may be coarser than what the evaluator reads (#814): `always` over 7 days;
 * `differs` when the short read had another value; null when it had none, failed or isn't in yet.
 */
export type Averaged = 'always' | 'differs' | null;

/** What a backtest says of its data's level; null for nothing. */
export function averagedNote(a: Averaged): string | null {
  if (a === null) return null;
  return ta(a === 'always' ? 'alerts.backtest.averagedLong' : 'alerts.backtest.averaged');
}

/**
 * A backtest's data (#673 §4.1, `useBacktestData`). `contextLoading` and `contextError`: the data
 * is ready but the context (routing and incidents) is not; `error` then holds the context's
 * failure. Until the context answers, or when it is not asked (no title), the figures that need it
 * are null: pages per month, matched, incidents and the lead time (`figuresContext`).
 */
export interface BacktestDataRun {
  readonly status: BacktestStatus;
  /** The joined data, with each series' past for a change condition. */
  readonly data: BacktestData | null;
  readonly error: unknown;
  readonly context: BacktestContext | null;
  /** What the figures read besides the simulation. */
  readonly figuresContext: FiguresContext;
  /**
   * The draft's core rule; null while its condition does not build one, or while an SLO burn
   * rule's lead does not cover its longest window (`problem`).
   */
  readonly rule: CoreRule | null;
  readonly problem: RuleProblem | null;
  readonly averaged: Averaged;
  /** Asks again for what a failed read is missing. */
  readonly retry: () => void;
  /** How many requests are answered, its own store: a count re-renders only what shows it. */
  readonly progress: Progress;
}

/** A backtest's state, simulated (`useBacktest`). */
export interface BacktestRun extends BacktestDataRun {
  /** The figures of `rule` (never another rule's); null until computed. */
  readonly figures: Figures | null;
  /** The simulation itself failed. */
  readonly simFailed: boolean;
}

/**
 * The core rule of a draft, or why there is none. An SLO burn rule simulates only over data whose
 * lead covers its longest window (`leadCovers`): `useBacktestData` reads that lead.
 */
export function coreRuleOf(d: RuleDraft): CoreRule | RuleProblem {
  if (checkDraft(d).some((f) => f.pointer.startsWith('/condition'))) return 'invalid';
  try {
    return fromSpec(specFromDraft(d));
  } catch (e) {
    if (e instanceof CoreError) return e.code === 'unsupported' ? 'unsupported' : 'invalid';
    throw e;
  }
}

/** Whether `d`'s lead covers `rule`'s longest burn window (any other rule: always). */
export function leadCovers(rule: CoreRule, d: BacktestData | null): boolean {
  const need = longestTicks(rule.cond);
  return need === 0 || (d !== null && (d.lead ?? 0) >= need);
}

/**
 * The lead to read for the data key `key` (#684 §4.4): per key the greatest `need` asked for, so a
 * shorter window reads nothing again; the first need of a key at once, a greater one after it has
 * settled for `LEAD_DEBOUNCE_MS`. 0 while the draft is not an SLO burn (`active`); while its
 * windows do not build a rule (`need` 0, a window being typed) the held lead stays, so the data
 * does not change under each keystroke.
 */
function useLeadMs(key: string, need: number, active: boolean): number {
  const [held, setHeld] = useState<{ readonly key: string; readonly ms: number } | null>(null);
  const mine = held?.key === key ? held.ms : 0;
  if (need > 0 && mine === 0) {
    // The key's first need: held at once (a state update during render, before any effect).
    setHeld({ key, ms: need });
  }
  useEffect(() => {
    if (mine === 0 || need <= mine) return undefined;
    const id = setTimeout(() => {
      setHeld({ key, ms: need });
    }, LEAD_DEBOUNCE_MS);
    return () => {
      clearTimeout(id);
    };
  }, [key, need, mine]);
  if (!active) return 0;
  return mine === 0 ? need : mine;
}

/**
 * Options of a backtest: `preview` overrides `previewDraft(draft)` in the data key and body;
 * `enabled` false reads nothing (default true; #627: a draft whose queries have not run, or a
 * condition the editor does not simulate).
 */
export interface BacktestOptions {
  readonly preview?: PreviewDraft;
  readonly enabled?: boolean;
}

/**
 * The data of a backtest of `draft` for `ownerTeam` over `window` (`ruleUid`: the saved rule, its
 * grid), and the context. Keys: the data `['backtest', binding, canonicalJson(preview), ownerTeam,
 * ruleUid, window]`, the past the same plus over, the context `contextKey`. The context needs the
 * rule's title (its alertname). A change of the rule's threshold, `for`, routing or notify reads
 * nothing again: only the query, its interval and filters, the binding and the window are keys.
 *
 * An SLO burn rule also reads its lead (#684 §4.4): the data key plus `['lead', leadMs]`, over
 * [from − leadMs, from − 1] at the window's level (`leadNeedMs`, held per data key by `useLeadMs`),
 * joined in front of the window (`joinLead`). A window edit the held lead covers reads nothing; a
 * longer one reads the lead alone again. While the lead does not cover the longest window (not read yet, failed,
 * or too short) the rule is null: no burn figures over a short lead. The problem is then
 * `unsupported`, unless a read failed (`error`).
 */
export function useBacktestData(
  draft: RuleDraft,
  ownerTeam: string,
  ruleUid: string | null,
  window: BacktestWindow,
  opts: BacktestOptions = {},
): BacktestDataRun {
  const api = useApi();
  const pd = opts.preview ?? previewDraft(draft);
  const binding = draft.tenant ?? '';
  const intervalMs = durationMs(draft.interval);
  const tooMany = intervalMs !== null && tickCount(window, intervalMs) > MAX_TICKS;
  const built = coreRuleOf(draft);
  const ruleJson = typeof built === 'string' ? '' : JSON.stringify(built);
  const rule = useMemo(
    () => (ruleJson === '' ? null : (JSON.parse(ruleJson) as CoreRule)),
    [ruleJson],
  );
  const overMs = rule?.cond.type === 'change' ? rule.cond.overMs : 0;
  const burnTicks = rule === null ? 0 : longestTicks(rule.cond);
  const need =
    burnTicks > 0 && intervalMs !== null ? leadNeedMs(burnTicks * intervalMs, intervalMs) : 0;
  const enabled = (opts.enabled ?? true) && intervalMs !== null && !tooMany && ownerTeam !== '';
  const base = { draft: pd, ownerTeam, ruleUid, window, intervalMs: intervalMs ?? 1 };
  const dataKey = [
    'backtest',
    binding,
    canonicalJson(pd),
    ownerTeam,
    ruleUid,
    window.fromMs,
    window.toMs,
  ];
  const [progress] = useState(() => new ReadProgress());
  // The answers of the reads that failed, for Retry: this data key's only, dropped once joined.
  const heldRef = useRef<{ key: string; parts: Map<string, Map<number, BacktestChunk>> }>({
    key: '',
    parts: new Map(),
  });
  const read = async (part: string, q: BacktestQuery, signal: AbortSignal) => {
    const key = canonicalJson(dataKey);
    if (heldRef.current.key !== key) {
      heldRef.current = { key, parts: new Map() };
      progress.reset();
    }
    const { parts } = heldRef.current;
    const held = parts.get(part) ?? new Map<number, BacktestChunk>();
    parts.set(part, held);
    const d = await fetchBacktest(api, q, signal, held, (c) => {
      progress.set(part.split(' ', 1)[0] ?? part, c);
    });
    parts.delete(part);
    return d;
  };
  const main = useQuery({
    queryKey: dataKey,
    queryFn: ({ signal }) => read('main', base, signal),
    enabled,
    retry: false,
    staleTime: STALE_MS,
  });
  const past = useQuery({
    queryKey: [...dataKey, 'past', overMs],
    queryFn: ({ signal }) => read(`past ${String(overMs)}`, { ...base, pastMs: overMs }, signal),
    enabled: enabled && overMs > 0,
    retry: false,
    staleTime: STALE_MS,
  });
  const leadMs = useLeadMs(canonicalJson(dataKey), need, draft.condition.type === 'sloBurn');
  const { fromMs, toMs } = window;
  const lead = useQuery({
    queryKey: [...dataKey, 'lead', leadMs],
    queryFn: ({ signal }) =>
      read(
        `lead ${String(leadMs)}`,
        { ...base, window: { fromMs: fromMs - leadMs, toMs: fromMs - 1 }, levelOf: window },
        signal,
      ),
    enabled: enabled && leadMs > 0,
    retry: false,
    staleTime: STALE_MS,
  });
  const joined = main.data;
  // The comparison (#814) comes after the data: it never delays or fails the backtest.
  const probeWindow = intervalMs === null ? null : probeOf(window, intervalMs);
  const probe = useQuery({
    queryKey: [...dataKey, 'probe'],
    queryFn: ({ signal }) => fetchProbe(api, { ...base, window: probeWindow ?? window }, signal),
    enabled: enabled && probeWindow !== null && joined !== undefined && joined !== 'noData',
    retry: false,
    staleTime: STALE_MS,
  });
  const probed = probe.data;
  const differ = useMemo(
    () =>
      joined !== undefined &&
      joined !== 'noData' &&
      probed !== undefined &&
      probed !== 'noData' &&
      differs(joined, probed),
    [joined, probed],
  );
  const pastData = overMs > 0 ? past.data : undefined;
  const leadData = leadMs > 0 ? lead.data : undefined;
  // A change condition needs both reads: no data (so no engine, no figures) until the past has
  // arrived too, and none while either read is in error, a failed background refetch that kept an
  // earlier answer included (r1 #1, r2 #1).
  // A failed read that is asked again (Retry of such a refetch keeps its error) loads.
  const mainFailed = main.error !== null;
  const pastFailed = overMs > 0 && past.error !== null;
  const leadFailed = leadMs > 0 && lead.error !== null;
  const retrying =
    (mainFailed && main.isFetching) ||
    (pastFailed && past.isFetching) ||
    (leadFailed && lead.isFetching);
  const data = useMemo((): BacktestData | null => {
    if (mainFailed || pastFailed || leadFailed) return null;
    if (joined === undefined || joined === 'noData') return null;
    let d = joined;
    if (overMs > 0) {
      if (pastData === undefined) return null;
      d = withPast(d, pastData, overMs);
    }
    if (leadMs > 0) {
      if (leadData === undefined) return null;
      d = joinLead(d, leadData, fromMs, leadMs);
    }
    return d;
  }, [joined, pastData, overMs, leadData, leadMs, fromMs, mainFailed, pastFailed, leadFailed]);
  const covered = rule === null || leadCovers(rule, data);
  const retry = (): void => {
    if (mainFailed) void main.refetch();
    if (pastFailed) void past.refetch();
    if (leadFailed) void lead.refetch();
  };
  const labelsKey = canonicalJson(specFromDraft(draft).labels ?? {});
  const ctxInputs = useMemo((): ContextInputs | null => {
    if (data === null || draft.title.trim() === '') return null;
    return {
      binding,
      ownerTeam,
      ruleUid,
      window: { fromMs, toMs },
      title: draft.title,
      severity: draft.severity,
      labels: JSON.parse(labelsKey) as Record<string, string>,
      series: contextSeries(data),
    };
  }, [data, binding, ownerTeam, ruleUid, fromMs, toMs, draft.title, draft.severity, labelsKey]);
  const context = useBacktestContext(ctxInputs);
  // A failed context, a failed background refetch that kept an earlier answer included, routes
  // nothing: its figures are unknown, never the stale ones.
  const ctx = context.error === null ? context.data : null;
  const notify = draft.notify;
  const figuresContext = useMemo(
    (): FiguresContext => ({
      history: ctx?.history ?? { available: false },
      routing: ctx === null ? null : { groups: ctx.groups, seriesGroups: ctx.seriesGroups },
      ruleLabels: JSON.parse(labelsKey) as Record<string, string>,
      notify,
    }),
    [ctx, notify, labelsKey],
  );
  const dataError: unknown = retrying
    ? null
    : (main.error ?? (overMs > 0 ? past.error : null) ?? (leadMs > 0 ? lead.error : null));
  // A longer burn window waits for its settling before its lead is read.
  const leadDue = !covered && need > leadMs;
  const error: unknown = dataError ?? (ctxInputs !== null ? context.error : null);
  let status: BacktestStatus = 'ready';
  if (tooMany) status = 'tooManyTicks';
  else if (!enabled) status = 'idle';
  else if (dataError !== null) status = 'error';
  else if (joined === 'noData' && !retrying) status = 'noData';
  else if (
    data === null ||
    leadDue ||
    (overMs > 0 && pastData === undefined) ||
    (leadMs > 0 && leadData === undefined)
  )
    status = 'loading';
  else if (ctxInputs !== null && context.error !== null) status = 'contextError';
  else if (ctxInputs !== null && context.pending) status = 'contextLoading';
  return {
    status,
    data,
    error,
    retry,
    progress,
    averaged: data === null ? null : isLong(window) ? 'always' : differ ? 'differs' : null,
    context: ctx,
    figuresContext,
    rule: covered ? rule : null,
    // A failed read is the backtest's error, not a missing lead.
    problem:
      typeof built === 'string' ? built : covered || dataError !== null ? null : 'unsupported',
  };
}

/**
 * The simulation engine of `data` (`createSimEngine`, #673 §3.3), made when the data arrives and
 * disposed when it changes or the caller unmounts; its figures' context follows `ctx` (a re-merge,
 * no re-simulation). Null while there is no data.
 */
export function useBacktestSim(
  data: BacktestData | null,
  ctx: FiguresContext,
  env?: SimEnv,
): SimEngine | null {
  const [engine, setEngine] = useState<SimEngine | null>(null);
  const envRef = useRef(env);
  useEffect(() => {
    if (data === null) return undefined;
    // The engine owns workers: the effect makes and disposes it (StrictMode-safe), and the state
    // hands it to the render.
    const e = createSimEngine(data, envRef.current);

    setEngine(e);
    return () => {
      e.dispose();
    };
  }, [data]);
  useEffect(() => {
    engine?.setContext(ctx);
  }, [engine, ctx]);
  return data === null ? null : engine;
}

const NO_SUBSCRIBE = (): (() => void) => () => undefined;
const NO_RESULT = (): SimResult | null => null;

/** The engine's latest result, re-read on every publication. */
export function useSimResult(engine: SimEngine | null): SimResult | null {
  const subscribe = useCallback(
    (cb: () => void) => (engine === null ? NO_SUBSCRIBE() : engine.subscribe(cb)),
    [engine],
  );
  const get = useCallback(() => (engine === null ? NO_RESULT() : engine.latest()), [engine]);
  return useSyncExternalStore(subscribe, get, get);
}

/** Whether the engine failed: a re-render when it does, none per result. */
export function useSimFailed(engine: SimEngine | null): boolean {
  return useSyncExternalStore(
    useCallback((cb: () => void) => engine?.subscribe(cb) ?? NO_SUBSCRIBE(), [engine]),
    () => engine?.status === 'error',
  );
}

/**
 * The backtest of `draft` (`useBacktestData` simulated by `useBacktestSim` as rule `draft`): its
 * figures only once computed for the draft's own rule.
 */
export function useBacktest(
  draft: RuleDraft,
  ownerTeam: string,
  ruleUid: string | null,
  window: BacktestWindow,
  opts: BacktestOptions = {},
): BacktestRun {
  const d = useBacktestData(draft, ownerTeam, ruleUid, window, opts);
  const engine = useBacktestSim(d.data, d.figuresContext);
  const { rule } = d;
  useEffect(() => {
    if (engine !== null && rule !== null) engine.run([{ id: 'draft', rule }]);
  }, [engine, rule]);
  const result = useSimResult(engine);
  const key = rule === null ? null : ruleKey(rule);
  const figures =
    result !== null && key !== null && result.keys.get('draft') === key
      ? (result.figures.get('draft') ?? null)
      : null;
  return { ...d, figures, simFailed: useSimFailed(engine) };
}

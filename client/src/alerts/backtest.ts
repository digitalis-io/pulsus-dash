/**
 * The backtest's fetch (#578 §4.1; T16 §4.5, ALR-011): the window is cut into chunks of at most
 * 10 000 ticks of the rule's grid (`POST …/alerting/backtest`), at most 3 in flight, joined by
 * series key on one index (in SharedArrayBuffers on a cross-origin-isolated page, #673 §4.1); a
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
import { checkDraft, specFromDraft, type RuleDraft } from './draft';
import type { Figures, FiguresContext } from './core/figures';
import { CoreError, fromSpec } from './core/rule';
import type { BacktestData, BacktestSeries } from './core/simulate';
import type { CoreRule } from './core/types';
import { createSimEngine, type SimEngine, type SimEnv } from './sim/pool';
import { ruleKey, type SimResult } from './sim/types';
import { sha256Hex } from './links/sha256';
import { durationMs, previewDraft } from './preview';

/** The most ticks of an SLO burn rule's lead (#684 §4.4): outside `MAX_TICKS`. */
export const MAX_LEAD_TICKS = 10_000;

/** The lead an SLO burn rule reads: stub. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- a stub until the lead lands
export function leadNeedMs(_longestMs: number, _intervalMs: number): number {
  return 0;
}

/** The most ticks a backtest window has. */
export const MAX_TICKS = 50_000;
/** The most ticks of one chunk. */
export const CHUNK_TICKS = 10_000;
/** The most series a backtest keeps. */
export const MAX_SERIES = 500;
/** The most chunk requests in flight. */
export const MAX_IN_FLIGHT = 3;
/** The longest wait before a chunk's one retry after 429. */
const MAX_RETRY_WAIT_MS = 5_000;
/** How long an answer stays fresh. */
const STALE_MS = 5 * 60_000;

export interface BacktestWindow {
  readonly fromMs: number;
  readonly toMs: number;
}

/** A chunk's time range, both ends inclusive. */
export interface Chunk {
  readonly fromMs: number;
  readonly toMs: number;
}

/** The window's tick count bound: ceil((to − from + 1) / interval). */
export function tickCount(w: BacktestWindow, intervalMs: number): number {
  return Math.ceil((w.toMs - w.fromMs + 1) / intervalMs);
}

/**
 * The window cut by time into [from + k·10 000·iv, min(from + (k+1)·10 000·iv − 1 ms, to)]: each
 * holds at most 10 000 ticks of the grid whatever its offset.
 */
export function chunksOf(w: BacktestWindow, intervalMs: number): Chunk[] {
  const span = CHUNK_TICKS * intervalMs;
  const out: Chunk[] = [];
  for (let from = w.fromMs; from <= w.toMs; from += span) {
    out.push({ fromMs: from, toMs: Math.min(from + span - 1, w.toMs) });
  }
  return out;
}

const hasTicks = (a: BacktestChunk | undefined): a is Exclude<BacktestChunk, { ticks: 0 }> =>
  a !== undefined && !('ticks' in a);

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
 * SharedArrayBuffers when `shared` (a cross-origin-isolated page).
 */
export function joinChunks(
  answers: readonly (BacktestChunk | undefined)[],
  intervalMs: number,
  cap: number = MAX_SERIES,
  shared: boolean = isolated(),
): BacktestData | 'noData' {
  const ranges = answers.filter(hasTicks);
  const first = ranges[0];
  const last = ranges.at(-1);
  if (first === undefined || last === undefined) return 'noData';
  const startMs = first.startMs;
  const n = Math.round((last.endMs - startMs) / intervalMs) + 1;
  const byKey = new Map<
    string,
    { labels: Readonly<Record<string, string>>; values: Float64Array }
  >();
  let truncated = false;
  for (const a of ranges) {
    if (a.completeness.truncated) truncated = true;
    for (const s of a.series) {
      let e = byKey.get(s.key);
      if (e === undefined) {
        if (byKey.size >= cap) {
          truncated = true;
          continue;
        }
        e = { labels: s.labels, values: nanArray(n, shared) };
        byKey.set(s.key, e);
      }
      for (let j = 0; j < s.timestamps.length; j++) {
        const i = Math.round(((s.timestamps[j] ?? NaN) - startMs) / intervalMs);
        if (i >= 0 && i < n) e.values[i] = s.values[j] ?? NaN;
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
 * is d's shifted back by pastMs); NaN where it has none.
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
}

/** The wait before a 429's retry: Retry-After (seconds), at most 5 s. */
function retryWaitMs(e: unknown): number {
  const after = isApiError(e) ? Number(e.detail.hint?.['retryAfter']) : NaN;
  return Number.isFinite(after) && after >= 0
    ? Math.min(after * 1_000, MAX_RETRY_WAIT_MS)
    : MAX_RETRY_WAIT_MS;
}

const aborted = (): DOMException => new DOMException('aborted', 'AbortError');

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

/**
 * Fetches and joins every chunk of `q`: at most 3 in flight; a 429 is retried once after
 * min(Retry-After, 5 s); any other error fails the backtest and aborts the chunks in flight, as
 * an abort of `signal` does. `onJoin` receives the join after every chunk.
 */
export async function fetchBacktest(
  api: Api,
  q: BacktestQuery,
  signal?: AbortSignal,
  onJoin?: (d: BacktestData | 'noData') => void,
): Promise<BacktestData | 'noData'> {
  if (tickCount(q.window, q.intervalMs) > MAX_TICKS) {
    throw new RangeError('backtest: too many ticks');
  }
  if (signal?.aborted === true) throw aborted();
  const chunks = chunksOf(q.window, q.intervalMs);
  const answers: (BacktestChunk | undefined)[] = chunks.map(() => undefined);
  const inner = new AbortController();
  const onAbort = (): void => {
    inner.abort();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const body = (c: Chunk): BacktestChunkRequest => ({
    draft: q.draft,
    ownerTeam: q.ownerTeam,
    from: c.fromMs,
    to: c.toMs,
    ...(q.ruleUid === null ? {} : { ruleUid: q.ruleUid }),
    ...(q.pastMs === undefined ? {} : { pastMs: q.pastMs }),
  });
  const one = async (c: Chunk): Promise<BacktestChunk> => {
    try {
      return await api.backtestChunk(body(c), inner.signal);
    } catch (e) {
      if (!isApiError(e, 'busy')) throw e;
      await sleep(retryWaitMs(e), inner.signal);
      return api.backtestChunk(body(c), inner.signal);
    }
  };
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < chunks.length && !inner.signal.aborted) {
      const k = next++;
      const c = chunks[k];
      if (c === undefined) return;
      answers[k] = await one(c);
      onJoin?.(joinChunks(answers, q.intervalMs));
    }
  };
  try {
    const workers = Array.from({ length: Math.min(MAX_IN_FLIGHT, chunks.length) }, worker);
    try {
      await Promise.all(workers);
    } catch (e) {
      inner.abort();
      await Promise.allSettled(workers);
      throw e;
    }
    if (inner.signal.aborted) throw aborted();
    return joinChunks(answers, q.intervalMs);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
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
  /** The draft's core rule; null while its condition does not build one (`problem`). */
  readonly rule: CoreRule | null;
  readonly problem: RuleProblem | null;
}

/** A backtest's state, simulated (`useBacktest`). */
export interface BacktestRun extends BacktestDataRun {
  /** The figures of `rule` (never another rule's); null until computed. */
  readonly figures: Figures | null;
}

/** The core rule of a draft, or why there is none. */
export function coreRuleOf(d: RuleDraft): CoreRule | RuleProblem {
  if (checkDraft(d).some((f) => f.pointer.startsWith('/condition'))) return 'invalid';
  try {
    const rule = fromSpec(specFromDraft(d));
    // SLO burn needs the history before the window (its lead), which this hook does not read yet
    // (#684 part 2): simulating the raw series as burn scores would be wrong.
    return rule.kind === 'sloBurn' ? 'unsupported' : rule;
  } catch (e) {
    if (e instanceof CoreError) return e.code === 'unsupported' ? 'unsupported' : 'invalid';
    throw e;
  }
}

/** Options of a backtest: `preview` overrides `previewDraft(draft)` in the data key and body. */
export interface BacktestOptions {
  readonly preview?: PreviewDraft;
}

/**
 * The data of a backtest of `draft` for `ownerTeam` over `window` (`ruleUid`: the saved rule, its
 * grid), and the context. Keys: the data `['backtest', binding, canonicalJson(preview), ownerTeam,
 * ruleUid, window]`, the past the same plus over, the context `contextKey`. The context needs the
 * rule's title (its alertname). A change of the rule's threshold, `for`, routing or notify reads
 * nothing again: only the query, its interval and filters, the binding and the window are keys.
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
  const enabled = intervalMs !== null && !tooMany && ownerTeam !== '';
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
  const main = useQuery({
    queryKey: dataKey,
    queryFn: ({ signal }) => fetchBacktest(api, base, signal),
    enabled,
    retry: false,
    staleTime: STALE_MS,
  });
  const past = useQuery({
    queryKey: [...dataKey, 'past', overMs],
    queryFn: ({ signal }) => fetchBacktest(api, { ...base, pastMs: overMs }, signal),
    enabled: enabled && overMs > 0,
    retry: false,
    staleTime: STALE_MS,
  });
  const joined = main.data;
  const pastData = overMs > 0 ? past.data : undefined;
  // A change condition needs both reads: no data (so no engine, no figures) until the past has
  // arrived too, and none while either read is in error, a failed background refetch that kept an
  // earlier answer included (r1 #1, r2 #1).
  const mainFailed = main.error !== null;
  const pastFailed = overMs > 0 && past.error !== null;
  const data = useMemo((): BacktestData | null => {
    if (mainFailed || pastFailed) return null;
    if (joined === undefined || joined === 'noData') return null;
    if (overMs === 0) return joined;
    return pastData === undefined ? null : withPast(joined, pastData, overMs);
  }, [joined, pastData, overMs, mainFailed, pastFailed]);
  const labelsKey = canonicalJson(specFromDraft(draft).labels ?? {});
  const { fromMs, toMs } = window;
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
  const dataError: unknown = main.error ?? (overMs > 0 ? past.error : null);
  const error: unknown = dataError ?? (ctxInputs !== null ? context.error : null);
  let status: BacktestStatus = 'ready';
  if (tooMany) status = 'tooManyTicks';
  else if (!enabled) status = 'idle';
  else if (dataError !== null) status = 'error';
  else if (joined === 'noData') status = 'noData';
  else if (data === null || (overMs > 0 && pastData === undefined)) status = 'loading';
  else if (ctxInputs !== null && context.error !== null) status = 'contextError';
  else if (ctxInputs !== null && context.pending) status = 'contextLoading';
  return {
    status,
    data,
    error,
    context: ctx,
    figuresContext,
    rule,
    problem: typeof built === 'string' ? built : null,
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
  return { ...d, figures };
}

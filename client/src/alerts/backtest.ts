/**
 * The backtest's fetch (#578 §4.1; T16 §4.5, ALR-011): the window is cut into chunks of at most
 * 10 000 ticks of the rule's grid (`POST …/alerting/backtest`), at most 3 in flight, joined by
 * series key on one index; a change condition fetches the same chunks again with
 * `pastMs = over`. The context (`POST …/alerting/backtest/context`) routes the joined series and
 * reads the incident history. The simulation and the figures run per rule change over the data
 * prepared once.
 *
 * A draft reads on the epoch grid; a saved rule (`ruleUid`) on its evaluator's offset grid. The
 * client never needs the offset: chunks are cut by time, and the server answers each on the grid.
 * A chunk with no tick of the grid answers `{ticks: 0}`, a no-op in the join; when every chunk
 * does, the backtest is `noData`.
 */
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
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
import { figures as figuresOf, type Figures } from './core/figures';
import { CoreError, fromSpec } from './core/rule';
import {
  prepare,
  simulate,
  type BacktestData,
  type BacktestSeries,
  type Simulation,
} from './core/simulate';
import type { CoreRule } from './core/types';
import { sha256Hex } from './links/sha256';
import { durationMs, previewDraft } from './preview';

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

/**
 * The chunks' answers joined (in chunk order, undefined = not yet answered): `startMs` is the
 * first non-empty chunk's start, a point's index (t − startMs) / interval; series by key in
 * first-seen order, at most `cap` (more → truncated), each a NaN-filled array of every tick.
 */
export function joinChunks(
  answers: readonly (BacktestChunk | undefined)[],
  intervalMs: number,
  cap: number = MAX_SERIES,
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
        e = { labels: s.labels, values: new Float64Array(n).fill(NaN) };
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
      const p = new Float64Array(d.n).fill(NaN);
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

/**
 * A backtest's state. `contextLoading` and `contextError`: the data and the simulation are ready
 * but the context (routing and incidents) is not; `error` then holds the context's failure. Until
 * the context answers, or when it is not asked (no title), the figures that need it are null:
 * pages per month, matched, incidents and the lead time.
 */
export interface BacktestRun {
  readonly status: BacktestStatus;
  /** The joined data, with each series' past for a change condition. */
  readonly data: BacktestData | null;
  readonly error: unknown;
  readonly context: BacktestContext | null;
  /** null while the condition does not build a core rule. */
  readonly simulation: Simulation | null;
  readonly figures: Figures | null;
}

/** The core rule of a draft; null while its condition does not build one. */
function coreRuleOf(d: RuleDraft): CoreRule | null {
  if (checkDraft(d).some((f) => f.pointer.startsWith('/condition'))) return null;
  try {
    return fromSpec(specFromDraft(d));
  } catch (e) {
    if (e instanceof CoreError) return null;
    throw e;
  }
}

/**
 * The backtest of `draft` for `ownerTeam` over `window` (`ruleUid`: the saved rule, its grid).
 * Keys: the data `['backtest', binding, canonicalJson(previewDraft), ownerTeam, ruleUid,
 * window]`, the past the same plus over, the context `contextKey`. The context needs the rule's
 * title (its alertname).
 */
export function useBacktest(
  draft: RuleDraft,
  ownerTeam: string,
  ruleUid: string | null,
  window: BacktestWindow,
): BacktestRun {
  const api = useApi();
  const pd = previewDraft(draft);
  const binding = draft.tenant ?? '';
  const intervalMs = durationMs(draft.interval);
  const tooMany = intervalMs !== null && tickCount(window, intervalMs) > MAX_TICKS;
  const rule = coreRuleOf(draft);
  const ruleKey = rule === null ? '' : JSON.stringify(rule);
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
  const data = useMemo((): BacktestData | null => {
    if (joined === undefined || joined === 'noData') return null;
    return pastData === undefined ? joined : withPast(joined, pastData, overMs);
  }, [joined, pastData, overMs]);
  const prepared = useMemo(() => (data === null ? null : prepare(data)), [data]);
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
  const simulation = useMemo(
    () =>
      prepared === null || ruleKey === ''
        ? null
        : simulate(prepared, JSON.parse(ruleKey) as CoreRule),
    [prepared, ruleKey],
  );
  // A failed context, a failed background refetch that kept an earlier answer included, routes
  // nothing: its figures are unknown, never the stale ones.
  const ctx = context.error === null ? context.data : null;
  const notify = draft.notify;
  const figures = useMemo(() => {
    if (simulation === null || data === null) return null;
    return figuresOf(simulation, data, {
      history: ctx?.history ?? { available: false },
      routing: ctx === null ? null : { groups: ctx.groups, seriesGroups: ctx.seriesGroups },
      ruleLabels: JSON.parse(labelsKey) as Record<string, string>,
      notify,
    });
  }, [simulation, data, ctx, notify, labelsKey]);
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
  return { status, data, error, context: ctx, simulation, figures };
}

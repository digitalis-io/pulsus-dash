/**
 * The Explore run (plan #63 Part C §3.1, §4.1, §4.4; plan #112 §3.10; SRF-027, SRF-030, PRF-030,
 * IA-020): the URL query sent as is with the run's inputs (the rate chip, the width, the step) as
 * one TanStack query under the `['data']` prefix (a newer key aborts the older request; the shell's
 * refresh cancels and reruns it). The server plans it (ADR-0021): every fact the page shows about
 * the sent query is read from the result's `planned`. The last success is kept in hook state
 * (D-RUN), so an error or a pending key never blanks the chart.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useApi } from '../app/providers';
import type { RunAt } from '../vis/useComparisonLayers';
import { layerSeries } from '../boards/comparisonRun';
import { useRangeStore } from '../data/useRangeStore';
import { chunkable, earlierLoad, planRangeView } from '../boards/rangeView';
import { useAnswers } from '../data/answered';
import { isShown } from '../data/isShown';
import { whenFree } from '../data/whenFree';
import { refusedForCost, StoreBypass, type Assembled, type RangeView } from '../data/rangeStore';
import type { PlannedQuery, RangeResult, RankStat } from '../data/decode';
import { rankedKind, rankToSend, topBy, type RankBy } from '../boards/rank';
import type { LabelFilter, TopRequest } from '../api/types';
import type { SeriesFrame } from '../data/frames';
import type { QueryLanguage } from '../editor/lang/types';
import { asOf, fromInstant, fromRange, type ExploreResult, type VisParam } from '../vis/autovis';
import type { FramePlan } from '../vis/framePlan';
import { rangeNamed, rangeOf } from '../vis/madeUp';
import { overQueryLimit } from './querySize';
import { canNarrow, cutHeld, manyInError, manyOf, MOST_HELD, restApart, type Many } from './cut';

/** The frame plan of a string result, whatever the vis. */
export const STRING_PLAN: FramePlan = { spec: null, data: null, notice: 'string' };

/** A refused Run: over 128 KB (the page's pre-check), or the server's 413 on the planned text. */
export type Refusal = 'queryTooLarge' | 'tooLong';

export interface RunOutcome {
  /** The URL query that ran (the editor text the server's positions refer to). */
  readonly text: string;
  /** What the server planned and sent. */
  readonly planned: PlannedQuery;
  readonly result: ExploreResult;
  /** What the series left out add up to (T07-044); absent: none are, or nobody knows. */
  readonly other?: SeriesFrame;
  /** Through the range store (#304 Part B §2): the scope epoch it was assembled under. */
  readonly scope?: string;
  /** As `PanelOutcome.partial`: a load that was let go with requests still out (#888). */
  readonly partial?: true;
  readonly durationMs: number;
}

export interface ExploreRun {
  /** `runKind(q, lang, degraded)`: null when `q` is blank, or no language and not degraded. */
  readonly kind: 'range' | 'instant' | null;
  /** `refusalOf(q)`: no request is made. */
  readonly refusal: 'queryTooLarge' | null;
  /** The outcome shown (D-RUN); always null when `q` is empty. */
  readonly shown: RunOutcome | null;
  /** The current key's error; null when none, or an `AbortError`. */
  readonly error: unknown;
  readonly fetching: boolean;
  /**
   * `shown` is the current key's own answer (its query, window and run), settled: no fetch in
   * flight, no error, not a kept or placeholder outcome, and the range store's view not behind
   * (#647: the alert overlays bind to it).
   */
  readonly current: boolean;
  /**
   * `shown` is a whole answer to the question asked now (`data/answered.ts`), or a refresh of it is
   * out, and nothing failed: only then an empty one is "No data" (#888).
   */
  readonly settled: boolean;
  /** `shown` is an answer to the question asked now, if maybe an older one (`data/answered.ts`), also when a refresh has failed. */
  readonly answers: boolean;
  /** Aborts the key's request in flight, its first fetch included, then fetches again. */
  readonly rerun: () => void;
  /** Ends the read in flight; nothing is read then until `rerun`, a refresh or another question. */
  readonly stop: () => void;
  /** It was stopped, and has no answer. */
  readonly stopped: boolean;
  /** Lines of another question stand there since: all that show, or some beside those of other queries. Null: none. */
  readonly old: 'all' | 'some' | null;
  /** The range was too much at once, and is read in shorter pieces now. */
  readonly inParts: boolean;
  /** #69 Part 1 §4.5: the range query at another window (the 3D comparison layers). */
  readonly runAt?: RunAt;
  /** `runAt`, and whether the source gave only a part of that time: a line that isn't there may have been. */
  readonly readAt?: ReadAt;
  /** The identity and scope `runAt` answers for (the run key, the epoch, the store scope, the store). */
  readonly runScope?: string;
}

/** The lines of another time. */
export type ReadAt = (
  ...a: Parameters<RunAt>
) => Promise<{ readonly series: readonly SeriesFrame[]; readonly isPart: boolean }>;

export interface RunInputs {
  readonly lang: QueryLanguage | null;
  /** The field's imports failed: run without a language when it is not loaded (#147). */
  readonly degraded: boolean;
  /** `chartGrid(fromMs, toMs, widthPx, vis is bars).stepMs`; null while the width is unknown. */
  readonly stepMs: number | null;
  readonly rate: boolean;
  /** `stepMs` is of bars that have a step per 4 px (`chartGrid`, #849); absent = false. */
  readonly bars?: boolean;
}

export interface RunInput {
  readonly tenant: string;
  readonly q: string;
  readonly inputs: RunInputs;
  /** Read through a ref by the query function: a width change within one step does not refetch. */
  readonly widthPx: number | null;
  readonly window: { readonly fromMs: number; readonly toMs: number };
  /** The window is one up to now (its `to` is `now`), however long ago that was (#857); absent = a fixed one. */
  readonly toNow?: boolean;
  /** The range as written (`now-1h|now|UTC`): a refresh keeps it (#888); absent = the window's times. */
  readonly range?: string;
  /** The clock anchor and the refresh epoch of the window (the range store's freshness, #304). */
  readonly anchorMs?: number;
  readonly epoch?: number;
  /** The label filters the server adds to every selector (#193); absent = none. */
  readonly filters?: readonly LabelFilter[];
  /** The vis Explore draws (`params.vis`) and the rank chosen (#543); absent = auto and mean. */
  readonly vis?: VisParam;
  readonly rankBy?: RankBy;
  /** The most series of an answer: one with more has its highest (T07-043). Absent = all of them. */
  readonly most?: number;
  /** The range of all series in place of any (T07-044); absent = no. */
  readonly asRange?: boolean;
  /** It is drawn as lines among those of others, so never as a heatmap; absent: as `vis` says. */
  readonly lines?: boolean;
  /** What was shown before is let go: this run is no longer of the same query. Absent: the last answer stays until the next. */
  readonly forget?: boolean;
}

/** True when the language (or `degraded`) and the step are known: the inputs of a run. */
export function runnable(i: RunInputs): boolean {
  return (i.lang !== null || i.degraded) && i.stepMs !== null;
}

/**
 * The route of `text`: an instant query when its type is scalar or string (Lezer's shape: the
 * server plans the text either way); null when blank, or without a language unless `degraded`
 * (#147): then every query is a range query. A loaded language always wins.
 */
export function runKind(
  text: string,
  lang: QueryLanguage | null,
  degraded = false,
): 'range' | 'instant' | null {
  if (text.trim() === '') return null;
  if (lang === null) return degraded ? 'range' : null;
  const vt = lang.shape(text).valueType;
  return vt === 'scalar' || vt === 'string' ? 'instant' : 'range';
}

/** Above 128 KB of UTF-8 (T09-015): nothing is sent. The server checks every other limit. */
export function refusalOf(text: string): 'queryTooLarge' | null {
  return overQueryLimit(text) ? 'queryTooLarge' : null;
}

/**
 * `['data', 'explore', tenant, q, kind, rate, fromMs, toMs, step, rank]` (`rank`: the stable top-k
 * statistic sent, null for none, #543; with how the answer is cut, where it may be), then the filters' JSON when there are any (#193).
 */
export function exploreRunKey(
  tenant: string,
  q: string,
  kind: 'range' | 'instant',
  rate: boolean,
  w: { readonly fromMs: number; readonly toMs: number },
  stepMs: number,
  rank:
    | RankStat
    | null
    | readonly [
        rank: RankStat | null,
        by: RankStat,
        buckets: boolean,
        most: number,
        range: boolean,
      ] = null,
  filters = '[]',
): readonly unknown[] {
  const k = ['data', 'explore', tenant, q, kind, rate, w.fromMs, w.toMs, stepMs, rank];
  return filters === '[]' ? k : [...k, filters];
}

const NO_FILTERS: readonly LabelFilter[] = Object.freeze([]);

/** JSON of the `[key, value]` pairs. */
const filtersJson = (f: readonly LabelFilter[]): string =>
  JSON.stringify(f.map((x) => [x.key, x.value]));

function isAbort(e: unknown): boolean {
  return e instanceof DOMException && e.name === 'AbortError';
}

/** The most that is read of another time beside an answer: no more are told apart. */
const MOST_BESIDE = 1000;

/** What is known of a question: what it is without its times, and the range as it is written, which a refresh keeps. */
interface Known {
  readonly of: string;
  readonly range: string;
  /** How often Run was pressed. */
  readonly seq: number;
}

interface Last extends Known {
  readonly outcome: RunOutcome;
  /** The question with its times. */
  readonly run: string;
  readonly tenant: string;
  /** The filters' JSON the outcome ran with (#193): it is never shown under another set. */
  readonly filters: string;
}

/** The filters' JSON of an `exploreRunKey` (`[]` when the key has none). */
const keyFilters = (k: readonly unknown[]): unknown => (k.length > 10 ? k[10] : '[]');

export function useExploreRun(a: RunInput): ExploreRun {
  const api = useApi();
  const queryClient = useQueryClient();
  const { tenant, q, inputs } = a;
  const { fromMs, toMs } = a.window;
  const toNow = a.toNow === true;
  const { lang, degraded, stepMs, rate, bars = false } = inputs;
  const filters = a.filters ?? NO_FILTERS;
  const fJson = filtersJson(filters);
  const kind = useMemo(() => runKind(q, lang, degraded), [q, lang, degraded]);
  // Stable top-k (#543, §3.5): a range run of a ranked vis (Auto too: a range Auto is never a stat)
  // sends its statistic, and never goes through the range store. The reducing kinds rank on boards
  // only (#549): Explore's bar chart, pie and stat run as written.
  const vis = a.vis ?? 'auto';
  const rank = kind === 'range' && rankedKind(vis) ? rankToSend(vis, a.rankBy, q) : null;
  const refusal = useMemo(() => refusalOf(q), [q]);
  const widthRef = useRef(a.widthPx);
  // The view the query function last loaded from the store: a refetch begun before this render
  // (Refresh now, Run) loads the previous view (#561).
  const loadingRef = useRef<RangeView | null>(null);
  useLayoutEffect(() => {
    widthRef.current = a.widthPx;
  });

  // The range run through the page's range store (#304 Part B §2), with Part A's eligibility;
  // the chart draws the visible slice, a one-window pan paints from held flanks.
  const store = useRangeStore();
  const owner = `explore:${useId()}`;
  const scope = useSyncExternalStore(
    (cb) => store.subscribe(tenant, cb),
    () => store.scopeOf(tenant),
  );
  const lease = useSyncExternalStore(
    (cb) => store.subscribe(tenant, cb),
    () => store.leaseValid(tenant),
  );
  const widthPx = a.widthPx;
  const anchorMs = a.anchorMs ?? toMs;
  // Run (rerun) asks again even when the store holds the window: a local epoch on top of the page's.
  const [runSeq, setRunSeq] = useState(0);
  const epoch = (a.epoch ?? 0) + runSeq;
  // A heatmap is one picture of all its buckets: it isn't cut (T07-043).
  const most = kind === 'range' && vis !== 'heatmap' ? (a.most ?? null) : null;
  const by = topBy(vis, a.rankBy);
  const isRange = a.asRange === true && most !== null;
  const buckets = vis === 'auto' && a.lines !== true && !isRange;
  const planned = useMemo(
    () =>
      store.enabled &&
      kind === 'range' &&
      rank === null &&
      stepMs !== null &&
      chunkable(q) &&
      widthPx !== null &&
      widthPx > 0
        ? planRangeView({
            tenant,
            scope,
            text: q,
            vars: '[]',
            ...(fJson === '[]' ? {} : { filters: fJson }),
            rate,
            line: true,
            bars,
            window: { fromMs, toMs },
            widthPx,
            epoch,
            anchorMs,
            // By what doesn't matter: a part that has to be cut isn't held.
            ...(most === null ? {} : { most: { k: MOST_HELD, by: 'mean' as const, buckets } }),
          })
        : null,
    [
      store,
      kind,
      rank,
      stepMs,
      q,
      widthPx,
      tenant,
      scope,
      rate,
      fromMs,
      toMs,
      epoch,
      anchorMs,
      fJson,
      bars,
      most,
      buckets,
    ],
  );
  const bypassed = useSyncExternalStore(
    (cb) => store.subscribe(planned?.idKey ?? '', cb),
    () => planned !== null && store.bypassed(planned),
  );
  const [last, setLast] = useState<Last | null>(null);
  const range = a.range ?? `${String(fromMs)}|${String(toMs)}`;
  const askedOf = JSON.stringify([tenant, q, kind, rate, fJson]);
  const askedRun = JSON.stringify([askedOf, rank, fromMs, toMs, stepMs]);
  const mine = last?.of === askedOf ? last : null;
  // An answer that was whole is held by the store from now on, in its parts, whatever the range is by then (T07-043).
  const isWhole =
    mine !== null
      ? mine.outcome.planned.top === undefined
      : planned !== null && !bypassed && store.peek(planned)?.stale.length === 0;
  const view = bypassed || (most !== null && !isWhole) ? null : planned;
  // What a source that doesn't give all series said is repeated while the same range moves on, and no longer.
  const [told, setTold] = useState<(Known & { readonly many: Many }) | null>(null);
  const isNow = (k: Known | null): boolean =>
    k?.of === askedOf && k.range === range && k.seq === runSeq;
  const many =
    told !== null && isNow(told)
      ? told.many
      : mine !== null && isNow(mine)
        ? manyOf(mine.outcome.planned, a.window)
        : undefined;
  const top: TopRequest | undefined =
    most === null
      ? undefined
      : {
          k: most,
          by,
          buckets,
          rest: isRange ? 'range' : 'sum',
          ...(many === undefined ? {} : { many }),
        };
  const key = useMemo(
    () =>
      kind === null || stepMs === null
        ? ['data', 'explore', tenant, q, null]
        : exploreRunKey(
            tenant,
            q,
            kind,
            rate,
            { fromMs, toMs },
            stepMs,
            most === null ? rank : [rank, by, buckets, most, isRange],
            fJson,
          ),
    [tenant, q, kind, rate, fromMs, toMs, stepMs, rank, most, by, buckets, isRange, fJson],
  );
  const enabled = kind !== null && runnable(inputs) && refusal === null;
  /** One read: the key, and what a refresh of it or Run changes. */
  const readId = JSON.stringify([key, epoch]);
  const [stoppedAt, setStoppedAt] = useState('');
  const isStopped = stoppedAt === readId;
  // Stop is about one read: who comes back to its question later asks it again.
  if (stoppedAt !== '' && !isStopped) setStoppedAt('');
  // What is retained the store goes on reading, so what was stopped is let go.
  useEffect(() => {
    if (!enabled || view === null || isStopped) return;
    store.retain(owner, view);
    return () => {
      store.release(owner);
    };
  }, [store, owner, view, enabled, isStopped]);
  const [partsAt, setPartsAt] = useState('');
  /** The question whose whole range was refused: its parts are asked for first from then on. */
  const refused = useRef<Known | null>(null);
  const fromAssembly = (a: Assembled, v: RangeView, durationMs: number): RunOutcome => ({
    text: q,
    planned: a.visible.planned,
    result: asOf(fromRange(a.visible), toMs, toNow),
    durationMs,
    scope: v.id.scope,
    ...(a.partial === true ? { partial: true as const } : {}),
  });

  if (a.forget === true && last !== null) setLast(null);
  const query = useQuery({
    queryKey: key,
    enabled,
    retry: false,
    structuralSharing: false,
    initialData: () => {
      const held = view === null ? null : store.peek(view);
      if (view !== null && held?.stale.length === 0) return fromAssembly(held, view, 0);
      // Of a whole answer nothing was cut, whatever it is ranked by now or drawn as.
      if (mine?.run !== askedRun) return undefined;
      // Nor is anything asked for to show fewer of what there is.
      return isWhole || canNarrow(mine.outcome, { most, by, buckets, range: isRange })
        ? mine.outcome
        : undefined;
    },
    placeholderData: (prev: RunOutcome | undefined, prevQuery) =>
      last !== null &&
      prevQuery?.queryKey[2] === tenant &&
      keyFilters(prevQuery.queryKey) === fJson &&
      (prev?.scope === undefined || (lease && prev.scope === scope))
        ? prev
        : undefined,
    queryFn: async ({ signal, queryKey }): Promise<RunOutcome> => {
      if (kind === null || stepMs === null) throw new Error('explore: a run without its inputs');
      const t0 = performance.now();
      const done = (planned: PlannedQuery, result: ExploreResult): RunOutcome =>
        restApart({
          text: q,
          planned,
          result,
          durationMs: Math.round(performance.now() - t0),
        });
      // A refused request is asked for again while the page shows this run (#813).
      const shown = (): boolean => isShown(queryClient, queryKey);
      const fromStore = async (v: RangeView): Promise<RunOutcome> => {
        loadingRef.current = v;
        const held = await store.load(owner, v, signal);
        return fromAssembly(held, v, Math.round(performance.now() - t0));
      };
      if (kind === 'range') {
        if (view !== null) {
          try {
            return await fromStore(view);
          } catch (e) {
            if (!(e instanceof StoreBypass)) throw e;
          }
        }
        // The store asks for the range in parts, as it does for a board.
        const isPossible = (): boolean =>
          most !== null && planned !== null && !store.bypassed(planned);
        const inParts = async (v: RangeView): Promise<RunOutcome> => {
          setPartsAt(readId);
          store.retain(owner, v);
          try {
            return await fromStore(v);
          } catch (e) {
            store.release(owner);
            throw e;
          }
        };
        if (view === null && planned !== null && isNow(refused.current) && isPossible()) {
          try {
            return await inParts(planned);
          } catch (e) {
            if (!(e instanceof StoreBypass)) throw e;
          }
        }
        const whole = store.scheduler.exec(signal, (sig, priority) =>
          whenFree(sig, shown, () =>
            api.queryRange(
              tenant,
              {
                query: q,
                fromMs,
                toMs,
                widthPx: widthRef.current ?? 0,
                rate,
                stepMs,
                ...(rank === null ? {} : { rank }),
                ...(top === undefined ? {} : { top }),
                priority,
                ...(filters.length === 0 ? {} : { filters }),
              },
              sig,
            ),
          ),
        );
        let r: RangeResult;
        try {
          r = await whole;
        } catch (e) {
          // The whole range at once is too much for the source.
          if (!refusedForCost(e) || (many ?? manyInError(e)) !== undefined) throw e;
          refused.current = { of: askedOf, range, seq: runSeq };
          if (planned === null || !isPossible()) throw e;
          try {
            return await inParts(planned);
          } catch (x) {
            throw isAbort(x) ? x : e;
          }
        }
        if (r.scope !== undefined && r.scope !== null) {
          store.observeScope(tenant, r.scope, store.now());
        }
        return done(r.planned, asOf(fromRange(r), toMs, toNow));
      }
      const r = await whenFree(signal, shown, () =>
        api.queryInstant(
          tenant,
          {
            query: q,
            atMs: toMs,
            stepMs,
            rangeMs: toMs - fromMs,
            ...(filters.length === 0 ? {} : { filters }),
          },
          signal,
        ),
      );
      return done(r.planned, fromInstant(r));
    },
  });

  const refetch = query.refetch;
  const rerun = useCallback(() => {
    setRunSeq((n) => n + 1);
    setStoppedAt('');
    void queryClient.cancelQueries({ queryKey: key, exact: true }).then(() => refetch());
  }, [queryClient, key, refetch]);
  const stop = useCallback(() => {
    setStoppedAt(readId);
    void queryClient.cancelQueries({ queryKey: key, exact: true });
  }, [queryClient, key, readId]);
  // A same-key view the held data no longer satisfies (Run, Refresh now): load again. A load in
  // flight for an older view is superseded at once, not awaited (#561); a cold load (no data yet)
  // alike, and an older load that ended with none.
  const behind =
    view !== null &&
    query.data !== undefined &&
    query.data.scope !== undefined &&
    !store.fresh(view);
  const fetchingNow = query.isFetching;
  const hasData = query.data !== undefined;
  // TanStack's `cancelRefetch` cancels only a fetch of a query that holds data (a placeholder is
  // not held): without, the load in flight is cancelled first, then the run refetched.
  const isOwn = hasData && !query.isPlaceholderData;
  useEffect(() => {
    if (!enabled || view === null || isStopped) return;
    const loading = loadingRef.current;
    const older = earlierLoad(loading, view) && (fetchingNow || !hasData);
    const stale = behind && (!fetchingNow || loading !== view);
    if (!older && !stale) return;
    if (isOwn || !fetchingNow) void refetch({ cancelRefetch: true });
    else void queryClient.cancelQueries({ queryKey: key, exact: true }).then(() => refetch());
  }, [behind, hasData, isOwn, view, enabled, isStopped, fetchingNow, refetch, queryClient, key]);

  const data = query.data;
  // Kept while rendering (not in an effect): the last success of this key that is not a placeholder.
  if (
    data !== undefined &&
    a.forget !== true &&
    !query.isPlaceholderData &&
    (last?.tenant !== tenant || last.filters !== fJson || last.outcome !== data)
  ) {
    setLast({
      tenant,
      filters: fJson,
      of: askedOf,
      run: askedRun,
      range,
      seq: runSeq,
      outcome: data,
    });
    if (told !== null) setTold(null);
  }
  const found = query.isError ? manyInError(query.error) : undefined;
  if (found !== undefined && !(told !== null && isNow(told)))
    setTold({ of: askedOf, range, seq: runSeq, many: found });

  const kept = last?.tenant === tenant && last.filters === fJson ? last.outcome : null;
  const candidate = q === '' ? null : query.isError ? kept : (data ?? kept);
  // Store-derived data past the lease, or of another scope, is not shown before revalidation.
  const leased = candidate?.scope !== undefined && (!lease || candidate.scope !== scope);
  const answer = leased ? null : candidate;
  const shown = useMemo(
    () => (answer === null ? null : cutHeld(answer, { most, by, buckets, range: isRange })),
    [answer, most, by, buckets, isRange],
  );
  const isFetching = query.isFetching;
  useEffect(() => {
    if (leased && enabled && !isStopped && !isFetching) void refetch();
  }, [leased, enabled, isStopped, isFetching, refetch]);
  const error = query.isError && !isAbort(query.error) ? query.error : null;
  // Not while the store's view is behind (a same-key rerun or refresh before its refetch began).
  const current = isOwn && answer === data && !fetchingNow && !behind && !query.isError;

  const byNow = most === null ? null : by;
  const question = JSON.stringify([tenant, q, kind, rate, rank, byNow, fJson, range]);
  const answers = useAnswers(answer, isOwn && answer === data && !query.isError, question);
  const settled = answers && !query.isError && shown?.partial !== true;

  // #69 Part 1 §4.5: the range query at a shifted window: in the store's requests when the data on screen
  // came from it (#819; not by whether the store admits the view now), else one request, through the
  // page's scheduler.
  const layerView = shown?.scope === undefined ? null : planned;
  // Beside an answer that was cut the same series are read, whatever was highest then.
  const beside = useMemo((): TopRequest | undefined => {
    if (most === null) return undefined;
    // Beside a whole answer all lines of then are read: those that are gone now are told of.
    if (shown?.result.kind !== 'series' || shown.planned.top === undefined)
      return { k: MOST_BESIDE, by };
    const again = manyOf(shown.planned, null);
    if (shown.planned.top.rest === 'range')
      return { k: most, by, rest: 'range', ...(again === undefined ? {} : { many: again }) };
    const keep = shown.result.series.map((s) => s.key);
    return { k: most, by, keep, ...(again === undefined ? {} : { many: again }) };
  }, [most, by, shown]);
  const readShifted = useCallback<ReadAt>(
    async (w, signal) => {
      if (layerView !== null) {
        const all = await layerSeries(store, layerView, w, signal, () => isShown(queryClient, key));
        const keep = beside?.keep;
        return {
          series:
            beside?.rest === 'range' && all.length > 0
              ? rangeOf(all)
              : keep === undefined
                ? all
                : all.filter((s) => keep.includes(s.key)),
          isPart: false,
        };
      }
      const r = await store.scheduler.exec(signal, (sig, priority) =>
        whenFree(
          sig,
          () => isShown(queryClient, key),
          () =>
            api.queryRange(
              tenant,
              {
                query: q,
                fromMs: w.fromMs,
                toMs: w.toMs,
                widthPx: a.widthPx ?? 0,
                rate,
                stepMs: stepMs ?? 0,
                ...(rank === null ? {} : { rank }),
                ...(beside === undefined ? {} : { top: beside }),
                priority,
                ...(filters.length === 0 ? {} : { filters }),
              },
              sig,
            ),
        ),
      );
      const result = fromRange(r);
      const cut = r.planned.top;
      return {
        series:
          result.kind !== 'series'
            ? []
            : cut?.rest === 'range'
              ? rangeNamed(result.series)
              : result.series,
        // The source's choice of another moment than that of the present may lack lines that it had.
        isPart:
          cut?.partial === true &&
          cut.rest !== 'range' &&
          (cut.asOfMs === undefined || cut.asOfMs !== beside?.many?.asOfMs),
      };
    },
    [
      stepMs,
      store,
      layerView,
      api,
      tenant,
      q,
      rate,
      filters,
      a.widthPx,
      rank,
      beside,
      queryClient,
      key,
    ],
  );
  const runShifted = useCallback<RunAt>(
    async (w, signal) => (await readShifted(w, signal)).series,
    [readShifted],
  );
  const canShift = kind === 'range' && stepMs !== null;
  const runAt: RunAt | undefined = canShift ? runShifted : undefined;
  const readAt: ReadAt | undefined = canShift ? readShifted : undefined;
  const backed = layerView !== null;
  const runScope = useMemo(
    () => JSON.stringify([...key, epoch, scope, backed]),
    [key, epoch, scope, backed],
  );

  const stopped = isStopped && !isFetching && !answers;
  return useMemo(
    () => ({
      kind,
      refusal,
      shown,
      error,
      fetching: query.isFetching,
      current,
      settled,
      answers,
      rerun,
      stop,
      stopped,
      old: stopped && shown !== null ? 'all' : null,
      inParts: partsAt === readId && query.isFetching,
      ...(runAt === undefined || readAt === undefined ? {} : { runAt, readAt, runScope }),
    }),
    [
      kind,
      refusal,
      shown,
      error,
      query.isFetching,
      current,
      settled,
      answers,
      rerun,
      stop,
      stopped,
      partsAt,
      readId,
      runAt,
      readAt,
      runScope,
    ],
  );
}

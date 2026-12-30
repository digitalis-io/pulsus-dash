/**
 * The run of one board panel (plan #64 §3.2, §4.1–§4.3; ADR-0021): the panel sends its raw text,
 * the board variables it references, the board window and its body width (range) or its step
 * (instant), and reads every fact about the sent query from the server's `planned`. One TanStack
 * query under `['data', 'panel', …]` (the shell's refresh reaches it; a new key aborts the old
 * request, PRF-030), fresh within the window epoch only (`staleTime: Infinity`, `BoardRunProvider`).
 * A window or step change keeps the previous outcome as the placeholder; any other change does not.
 * A bar chart with a baseline offset (or its ghost on), or a stat with one (#174), sends the same
 * query on the window moved back by the offset beside the main one, in the same query function
 * (plan #173 Part 3b §4.2); the value shows as soon as it answers, the comparison when it lands
 * (#828).
 * A LogQL panel runs through `useLogPanelRun` (plan #67 §3.3); both hooks are called on every render
 * and the inactive one sends nothing and loads no language.
 */
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import { useApi } from '../app/providers';
import { isApiError, type DataPanelSpec } from '../api/types';
import { useAnswers } from '../data/answered';
import { isShown } from '../data/isShown';
import { StoreBypass, type RangeView } from '../data/rangeStore';
import { withTimeout } from '../data/requestTimeout';
import { perStep } from '../data/perStep';
import { chartGrid } from '../data/step';
import { whenFree } from '../data/whenFree';
import type { Diagnostic } from '../editor/lang/types';
import type { TimeWindow } from '../engine/api';
import { refusalOf, runKind, type Refusal } from '../explore/useExploreRun';
import { asOf, fromInstant, fromRange } from '../vis/autovis';
import { noDataOf } from '../vis/noData';
import { baselineOffset, OFFSET_MS } from './baseline';
import { BoardRunContext } from './boardRunContext';
import type { PanelTime } from './heldTime';
import { useTimeContext } from '../state/useTimeContext';
import { PENDING_KINDS, runsInstant } from './options';
import {
  panelIdleKey,
  panelQuestion,
  panelRunKey,
  sameExceptWindow,
  sameKey,
  type Baseline,
  type PanelOutcome,
  type PanelState,
  type PanelStream,
} from './panelRun';
import { filledOf, fromStore, outcomeOf, useStoreRun } from './panelStore';
import { chunkable, earlierLoad, sameLoad } from './rangeView';
import { requestShareOf } from './requestShare';
import { useLogPanelRun } from './useLogPanelRun';
import { useQueryLanguage } from './useQueryLanguage';
import type { RunAt } from '../vis/useComparisonLayers';
import { layerSeries } from './comparisonRun';
import { variableBlock, type WideAllowed } from './variableBlock';
import { panelVars } from './variableRefs';
import { primaryQuery, type QueryRef } from './panelQueries';
import { rankFinite, rankKey, rankToSend, type RankStat } from './rank';

/**
 * The view each query's function last loaded from the store (#561), per query, not per run: the
 * board panel behind an open editor and the editor's preview run one query (#596), so a load either
 * starts is the other's too. Without, each took the other's load for an older one and cancelled
 * and restarted it, without end. Held by the query object: gone with it.
 */
const LOADS = new WeakMap<object, RangeView>();

function queryOf(qc: QueryClient, key: readonly unknown[]): object | undefined {
  return qc.getQueryCache().find({ queryKey: key, exact: true });
}

export interface PanelRunInput {
  readonly tenant: string;
  readonly panel: DataPanelSpec;
  /** The text to run: the saved text, or the dialog's run text for the edited panel (§4.4). */
  readonly text: string;
  /** In the viewport, full screen open, or the preview. */
  readonly enabled: boolean;
  /** The board panel body's width (§3.4). */
  readonly widthPx: number | null;
  /** Runs of the same text (the editor's Run, plan #67 §3.3): a new LogQL pager each; default 0. */
  readonly runSeq?: number;
  /** The panel behind its open editor: a LogQL stream panel holds no pager (the preview has one). */
  readonly editing?: boolean;
  /**
   * The edited panel's Query field failed to load an import (#147): runs as `runKind`'s degraded
   * (without a language, the range route). Default false. The LogQL run ignores it.
   */
  readonly degraded?: boolean;
  /** The bar chart's baseline ghost is on (plan #173 Part 3b §4.2); default false. */
  readonly ghost?: boolean;
  /**
   * False: a multi-query panel's unused slot (#204, `usePanelRuns`): both language hooks are
   * inactive, nothing is sent and no language loads. Default true.
   */
  readonly active?: boolean;
  /**
   * The stable top-k statistic the range run sends (#543, SRF-079): null runs per step (an
   * expression, or a source an expression uses, §4.2); absent: `rankToSend` of the panel's kind,
   * its query's `rankBy` and the text.
   */
  readonly rank?: RankStat | null;
  /** With `rank` (#549): it ranks on finite samples only; absent: `rankFinite` of the kind. */
  readonly rankFinite?: boolean;
  /** Bars have a step per 4 px (`perStep` of every query of the panel, #849); absent: of `text`. */
  readonly perStep?: boolean;
  /** The least step of the panel (`stepLimits`, ADR-0092); absent or 0: the width's alone. */
  readonly minStepMs?: number;
  /** The query's data interval (`stepLimits`); absent: 15 s. */
  readonly scrapeMs?: number | undefined;
  /**
   * The panel's settings as written (`settingTexts`): their variables block the run as the text's do,
   * and aren't sent.
   */
  readonly settings?: string;
  /** The variables whose too long All the panel may take as every value of the label (`usePanelRuns`); absent: none. */
  readonly wide?: WideAllowed;
  /**
   * The panel's time (`usePanelTime`: the board's, held across a tick while its request is in
   * flight); absent: the board's time.
   */
  readonly time?: PanelTime;
}

export type { PanelOutcome };

export interface PanelRun {
  /** The text this run is for (`diagnostics` index into it). */
  readonly text: string;
  readonly blocked: PanelState | null;
  /** The client hint, or the server's `variable.missing` names (§4.2). */
  readonly missing: readonly string[];
  /** `variableTooMany`: the label of the variable whose selection is too large (plan #289). */
  readonly tooMany: string | null;
  /** `variableNewer`: the label of the variable that only a newer version of the page knows. */
  readonly newerVariable?: string | null;
  /** `variablePattern`: the label of the variable whose text isn't a regular expression of its own. */
  readonly badPattern?: string | null;
  /** `variableEmpty`: the label of the variable whose All lists nothing (#888 A3f). */
  readonly emptyVariable?: string | null;
  /** `refused` as too long: the label of the listed All that takes the most of the query (#888 A3f). */
  readonly longVariable?: string | null;
  /** `queryTooLarge` (the pre-check) or `tooLong` (the server's 413). */
  readonly refusal: Refusal | null;
  /** The language and width are known and nothing blocks the run. */
  readonly ready: boolean;
  /** The key's data, or the placeholder (§4.3). */
  readonly outcome: PanelOutcome | null;
  /** Null for none, for an `AbortError`, and for a missing variable or a 413. */
  readonly error: unknown;
  /** Indices into `text`; [] unless `queryInvalid`. */
  readonly diagnostics: readonly Diagnostic[];
  readonly fetching: boolean;
  readonly stepMs: number | null;
  /** Every window of the panel's queries grows with the step (`perStep`): a state timeline's times (#857). */
  readonly perStep?: boolean;
  /** `planned.expanded` of the current key's own response only (§3.5); else null. */
  readonly expanded: string | null;
  /** The LogQL stream path's pager and controls (plan #67); else null. */
  readonly stream: PanelStream | null;
  /** `outcome` is the previous key's result (TanStack `isPlaceholderData`; plan #234 Part 3 §2). */
  readonly placeholder: boolean;
  /** Runs the current key again (TanStack `refetch()`; the geomap's Retry). */
  readonly retry: () => void;
  /**
   * `outcome` was given to another question (`data/answered.ts`): the time range was changed, not
   * refreshed, and its own answer is out. Older data stand in the meantime; "No data" doesn't (#888).
   */
  readonly moved?: boolean;
  /** `held`: the range store serves it; `bypass`: admission refused, the single request; `off`: not eligible (#304 §4.1). */
  readonly store: 'held' | 'bypass' | 'off';
  /** The outcome's rank (Part B): 0 a fill from other steps, 1 the view's own step; null: none. */
  readonly rank: 0 | 1 | null;
  /** Held spans not fresh for the view (#304 §4.3). */
  readonly stale: readonly TimeWindow[];
  /** `blocked` `expression`: the multi-query panel's expression that does not expand (#204). */
  readonly expression?: ExpressionRefusal;
  /**
   * #69 Part 1 §4.5: the panel's range query at another window, under the panel's tenant and
   * scopes (the 3D comparison layers); absent for a panel that runs no range query.
   */
  readonly runAt?: RunAt;
  /**
   * The identity and scope `runAt` answers for (the run key: tenant, panel, expanded query,
   * variables, step and window; the refresh epoch, the store scope and whether the data shown
   * came from the store): the comparison layers' scope.
   */
  readonly runScope?: string;
}

/** An expression of a multi-query panel that cannot run (#204, `expandExpression`). */
export interface ExpressionRefusal {
  /** The expression's own ref. */
  readonly ref: QueryRef;
  readonly reason: 'unknown' | 'expression' | 'none';
  /** The ref it names, for `unknown` and `expression`. */
  readonly named?: QueryRef;
}

/**
 * The longest a refresh's new value waits for its baseline while the panel shows the earlier value
 * with its own (#828): the pair changes at once, instead of blanking the comparison each time.
 */
const COMPARE_HOLD_MS = 5_000;

/** Settles when `p` does, or after `ms`. */
async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    p,
    new Promise((done) => {
      timer = setTimeout(done, ms);
    }),
  ]);
  clearTimeout(timer);
}

const NO_DIAGNOSTICS: readonly Diagnostic[] = Object.freeze([]);
const NO_NAMES: readonly string[] = Object.freeze([]);
const NO_RETRY = (): void => undefined;
export const NO_STALE: readonly TimeWindow[] = Object.freeze([]);

export function isAbort(e: unknown): boolean {
  return e instanceof DOMException && e.name === 'AbortError';
}

/** The `variable.missing` names of a 400, in field order; null for any other error. */
export function missingOf(e: unknown): string[] | null {
  if (!isApiError(e, 'invalid') || e.fields.length === 0) return null;
  if (!e.fields.every((f) => f.messageKey === 'variable.missing')) return null;
  return e.fields.map((f) => f.pointer.replace(/^\/vars\//, ''));
}

/** The panel's run: its language's hook (plan #67 §3.3). */
export function usePanelRun(a: PanelRunInput): PanelRun {
  const active = a.active ?? true;
  const logql = primaryQuery(a.panel).lang === 'logql';
  const prom = usePromPanelRun(a, active && !logql);
  const logs = useLogPanelRun(a, active && logql);
  return logql ? logs : prom;
}

/** A PromQL panel's run; inactive (a LogQL panel), an idle key and no language. */
function usePromPanelRun(a: PanelRunInput, active: boolean): PanelRun {
  const api = useApi();
  const { vars, states, labels, timeReady } = useContext(BoardRunContext);
  // The panel's time: the board's, held across a tick while its request is in flight.
  const board = useTimeContext();
  const { window, anchorMs, refreshEpoch } = a.time ?? board;
  const { tenant, panel, text, enabled, widthPx, scrapeMs } = a;
  const minStepMs = a.minStepMs ?? 0;
  const settings = a.settings ?? '';
  const { fromMs, toMs } = window;
  const { lang, failed } = useQueryLanguage(active ? 'promql' : null);
  const degraded = a.degraded ?? false;

  const block = useMemo(
    () => variableBlock(`${text}\n${settings}`, vars, states, labels, a.wide),
    [text, settings, vars, states, labels, a.wide],
  );
  const hint = block.missing;
  const refusedEarly = useMemo(() => refusalOf(text), [text]);
  const pre: PanelState | null = !active
    ? null
    : PENDING_KINDS.has(panel.vis.kind)
      ? 'kindUnavailable'
      : panel.vis.kind === 'logs'
        ? 'logs'
        : text.trim() === ''
          ? 'empty'
          : refusedEarly !== null
            ? 'refused'
            : block.newer !== null
              ? 'variableNewer'
              : block.badPattern !== null
                ? 'variablePattern'
                : block.tooMany !== null
                  ? 'variableTooMany'
                  : hint.length > 0
                    ? 'variable'
                    : failed && !degraded
                      ? 'langFailed'
                      : block.empty !== null && !block.loading
                        ? 'variableEmpty'
                        : null;

  const covers = a.perStep ?? perStep(text, 'promql');
  const bars = panel.vis.kind === 'bars' && covers;
  // Nothing is planned before the board's time is set (§4.6).
  const stepMs =
    timeReady && widthPx !== null && widthPx > 0
      ? (chartGrid(fromMs, toMs, widthPx, bars, minStepMs)?.stepMs ?? null)
      : null;
  // A panel of `INSTANT_KINDS` with `queryType: 'instant'` sends one instant query at the window's
  // end (T22-020): a stat (#292), a table (v25), a gauge and a bullet (v26), and a bar chart, pie,
  // bar gauge and histogram (v29, #551).
  const tileKind =
    panel.vis.kind === 'stat' || panel.vis.kind === 'gauge' || panel.vis.kind === 'bullet';
  const instantRun = runsInstant(panel.vis);
  const kind = useMemo(
    // A loading variable holds the idle key: the panel shows Loading (plan #289 §4.4).
    () => {
      if (!active || !timeReady || pre !== null || block.loading) return null;
      const k = runKind(text, lang, degraded);
      return instantRun && k !== null ? 'instant' : k;
    },
    [active, timeReady, pre, block.loading, text, lang, degraded, instantRun],
  );
  // Stable top-k (#543, §4.2): a range run of a ranked kind with a top-k sends its statistic, and
  // never goes through the range store (the set depends on the whole window).
  const rankBy = panel.query?.rankBy;
  const topk =
    kind !== 'range'
      ? null
      : a.rank !== undefined
        ? a.rank
        : rankToSend(panel.vis.kind, rankBy, text, panel.vis.options);
  const finite =
    topk !== null &&
    (a.rank !== undefined ? (a.rankFinite ?? false) : rankFinite(panel.vis.kind, rankBy));
  const sentPairs = useMemo(() => panelVars(text, vars), [text, vars]);
  const varsJson = useMemo(() => JSON.stringify(sentPairs), [sentPairs]);
  // The bar chart's baseline run (plan #173 Part 3b §4.2), and a stat's (T22-012, #174): its
  // offset, or null for none. A stat has no ghost toggle: only its saved offset runs it.
  const ghost = a.ghost ?? false;
  const off =
    panel.vis.kind === 'barchart'
      ? baselineOffset(panel.vis.options, ghost)
      : tileKind
        ? baselineOffset(panel.vis.options, false)
        : null;
  const baselineMs = off === null ? null : OFFSET_MS[off];
  const runKey = useMemo(
    () =>
      kind !== null && stepMs !== null
        ? panelRunKey(
            tenant,
            panel.id,
            { text, vars: varsJson, scrapeMs },
            rankKey(topk, finite),
            kind,
            stepMs,
            { fromMs, toMs },
            baselineMs,
          )
        : null,
    [
      kind,
      stepMs,
      tenant,
      panel.id,
      text,
      varsJson,
      scrapeMs,
      topk,
      finite,
      fromMs,
      toMs,
      baselineMs,
    ],
  );
  const key = useMemo(
    () => runKey ?? panelIdleKey(tenant, panel.id, text),
    [runKey, tenant, panel.id, text],
  );

  // Store-backed (#304 §4.1): a line panel's PromQL range run, chunkable, no baseline, not
  // degraded. Other kinds keep today's single request (through the scheduler).
  const eligible =
    panel.vis.kind === 'line' &&
    runKey !== null &&
    kind === 'range' &&
    topk === null &&
    baselineMs === null &&
    !degraded &&
    chunkable(text) &&
    widthPx !== null &&
    widthPx > 0;
  const sr = useStoreRun(
    tenant,
    eligible
      ? {
          tenant,
          text,
          vars: varsJson,
          rate: true,
          line: panel.vis.kind === 'line',
          ...(minStepMs > 0 ? { minMs: minStepMs } : {}),
          ...(scrapeMs === undefined ? {} : { scrapeMs }),
          window: { fromMs, toMs },
          widthPx,
          epoch: refreshEpoch,
          anchorMs,
        }
      : null,
    enabled && runKey !== null,
    key,
  );
  const view = sr.backed ? sr.view : null;
  const { store } = sr;
  // Part B §4.3: the placeholder while the view's own run loads: a fill from the family's other
  // steps (rank 0), or the view's own data once held (rank 1), so the panel never drops back to
  // loading between the fill and the answer.
  const filled = useSyncExternalStore(
    (cb) => store.subscribe(view?.idKey ?? '', cb),
    useMemo(() => filledOf(store, view), [store, view]),
  );

  // Read by the query function: a width change within one step does not refetch.
  const widthRef = useRef(widthPx);
  // What was shown last (Part B: a rank 1 answer over a rank 0 fill of the same key crossfades).
  const shownRef = useRef<{
    readonly key: readonly unknown[];
    readonly rank: 0 | 1;
  } | null>(null);
  // The comparison shown last, and the time range and offset it was asked for with (#828).
  const toNow = board.search.to === 'now';
  const range = `${board.search.from}|${board.search.to}|${board.timeZone}`;
  const comparedRef = useRef<{
    readonly range: string;
    readonly baselineMs: number | null;
    readonly baseline: Baseline | undefined;
  } | null>(null);
  // The view the query function last loaded is kept in `LOADS` (#561): the shell's Refresh now
  // refetches with the previous render's query function, so its view is one refresh epoch behind.
  const qc = useQueryClient();
  useLayoutEffect(() => {
    widthRef.current = widthPx;
  });

  const query = useQuery({
    queryKey: key,
    enabled: enabled && runKey !== null,
    // Fresh within the window epoch only: the provider invalidates (§4.1). A value whose refused
    // baseline was given up off screen is asked for again when the panel returns (#828).
    staleTime: (q) =>
      q.state.data?.baseline === 'pending' || q.state.data?.comparing !== undefined ? 0 : Infinity,
    ...(view === null ? {} : { gcTime: 0 }),
    retry: false,
    structuralSharing: false,
    // A pan within held data is painted in its first render, with no request (PRF-028).
    initialData:
      view === null
        ? undefined
        : () => {
            const held = store.peek(view);
            return held !== null && held.stale.length === 0
              ? outcomeOf(key, held, view.id.scope)
              : undefined;
          },
    placeholderData: (prev: PanelOutcome | undefined, prevQuery) => {
      const before =
        prevQuery === undefined ||
        prevQuery.state.status === 'error' ||
        !sameExceptWindow(prevQuery.queryKey, key) ||
        // Store-derived data is reused only under its scope and a valid lease (§4.5).
        (fromStore(prev) && (!sr.lease || prev?.scope !== sr.scope))
          ? undefined
          : prev;
      if (view === null || filled === null) return before;
      const fill = outcomeOf(key, filled, view.id.scope);
      // With nothing to draw in it yet, it doesn't take the place of a whole answer (#888).
      return before !== undefined &&
        before.partial !== true &&
        noDataOf(panel.vis.kind, fill.result) !== null
        ? before
        : fill;
    },
    // Each request is bounded (`withTimeout`, here and in the store) from its start: a stalled one
    // settles as a `timeout` error, and time in the scheduler's queue doesn't count (#811).
    queryFn: async ({ signal, queryKey }): Promise<PanelOutcome> => {
      if (kind === null || stepMs === null) throw new Error('panel: a run without its inputs');
      if (view !== null) {
        try {
          // Part B §4.3: a run that starts over a rank 0 fill of this key crossfades into it.
          const overFill = store.peek(view) === null && store.peekFilled(view)?.rank === 0;
          const shown = shownRef.current;
          const overShown = shown?.rank === 0 && sameKey(shown.key, queryKey);
          const q = queryOf(qc, queryKey);
          if (q !== undefined) LOADS.set(q, view);
          const held = await store.load(sr.owner, view, signal);
          const fade =
            held.rank === 1 && (overFill || overShown) ? ('crossfade' as const) : undefined;
          return outcomeOf(queryKey, held, view.id.scope, fade);
        } catch (e) {
          // Admission refused (§4.2): today's single request below.
          if (!(e instanceof StoreBypass)) throw e;
        }
      }
      const sent = Object.fromEntries(sentPairs);
      const widthPx = widthRef.current ?? 0;
      // Panels that send the same request at the same time share one fetch: keyed by the full
      // request, the tenant's scope and the refresh epoch (the refresh churn).
      const share = requestShareOf(api);
      const scope = store.scopeOf(tenant);
      // A refused request is asked for again while a panel that shows this query is on screen (#813).
      const shown = (): boolean => isShown(qc, queryKey);
      // One request: the panel's window, or that window moved back by `shift` (the baseline).
      // Every board range request runs through the page's one scheduler (§4.6).
      const request = async (
        shift: number,
        s: AbortSignal,
        onWait?: (on: boolean) => void,
      ): Promise<PanelOutcome> => {
        if (kind === 'range') {
          const req = {
            query: text,
            fromMs: fromMs - shift,
            toMs: toMs - shift,
            widthPx,
            vars: sent,
            rate: true,
            // The step chosen above (two points per CSS px, bars a step per 4), not the server's from the width.
            stepMs,
            ...(scrapeMs === undefined ? {} : { scrapeMs }),
            ...(topk === null ? {} : { rank: topk, rankFinite: finite }),
          };
          const r = await share.run(
            JSON.stringify(['range', tenant, scope, refreshEpoch, req]),
            s,
            (shared, anyShown, waits) =>
              store.scheduler.exec(shared, (sig, priority) =>
                whenFree(
                  sig,
                  anyShown,
                  () => {
                    waits(false);
                    return withTimeout(sig, (one) =>
                      api.queryRange(tenant, { ...req, priority }, one),
                    );
                  },
                  {
                    onRefused: () => {
                      waits(true);
                    },
                  },
                ),
              ),
            shown,
            onWait,
          );
          if (r.scope !== undefined && r.scope !== null) {
            store.observeScope(tenant, r.scope, store.now());
          }
          return {
            key: queryKey,
            planned: r.planned,
            result: asOf(fromRange(r), req.toMs, toNow && shift === 0),
          };
        }
        // The window's length goes with it: `$__range` is the panel's window (#563).
        const req = {
          query: text,
          atMs: toMs - shift,
          vars: sent,
          stepMs,
          ...(scrapeMs === undefined ? {} : { scrapeMs }),
          rangeMs: toMs - fromMs,
        };
        const r = await share.run(
          JSON.stringify(['instant', tenant, scope, refreshEpoch, req]),
          s,
          (shared, anyShown, waits) =>
            whenFree(
              shared,
              anyShown,
              () => {
                waits(false);
                return withTimeout(shared, (one) => api.queryInstant(tenant, req, one));
              },
              {
                onRefused: () => {
                  waits(true);
                },
              },
            ),
          shown,
          onWait,
        );
        return { key: queryKey, planned: r.planned, result: fromInstant(r) };
      };
      if (baselineMs === null) return request(0, signal);
      // The value doesn't wait for its baseline (#828): it is put in the cache as soon as it is
      // there, the baseline `pending` and the fetch still running, and the answer replaces it. So
      // the pair is always of one fetch: an auto-refresh tick lets a request in flight land (not a
      // wait to be sent again, `inFlight`), and Refresh now, a new key or an unmount abort it. A
      // value left from an aborted fetch is no longer this one's: the panel loads.
      const left = qc.getQueryData<PanelOutcome>(queryKey);
      if (left?.comparing !== undefined) {
        qc.setQueryData<PanelOutcome>(queryKey, { ...left, comparing: 'left' });
      }
      // One run controller linked to the query's signal (§4.2): the query's abort (a new key, an
      // unmount) aborts both requests; a failed main request aborts the baseline. A failed
      // baseline never fails the panel.
      const run = new AbortController();
      const onAbort = (): void => {
        run.abort(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        const main = request(0, run.signal).catch((e: unknown) => {
          run.abort();
          throw e;
        });
        // The value once it shows, whether its baseline was refused and waits, and what to do then.
        const at: {
          value: PanelOutcome | null;
          waits: boolean;
          landed: boolean;
          refused: () => void;
        } = { value: null, waits: false, landed: false, refused: () => undefined };
        // What the panel showed last with this range and offset, if it did.
        const compared = (): Baseline | undefined => {
          const c = comparedRef.current;
          return c?.range === range && c.baselineMs === baselineMs ? c.baseline : undefined;
        };
        const publish = (): void => {
          if (at.value === null || at.landed || run.signal.aborted) return;
          qc.setQueryData<PanelOutcome>(queryKey, {
            ...at.value,
            // A comparison that failed before keeps its note until this one answers.
            baseline: compared() === 'failed' ? 'failed' : 'pending',
            comparing: at.waits ? 'waiting' : 'sent',
          });
        };
        // Refused while off screen, it is still to come; else a baseline without an answer failed.
        const waits = (on: boolean): void => {
          at.waits = on;
          if (on) at.refused();
          publish();
        };
        const compare = (): Promise<Baseline> => {
          waits(false);
          return request(baselineMs, run.signal, waits).then(
            (o) => o.result,
            (e: unknown) => (isApiError(e, 'busy') && !shown() ? 'pending' : 'failed'),
          );
        };
        const base = (async (): Promise<Baseline> => {
          let b = await compare();
          if (b === 'pending') {
            // Back on screen before the value is in: asked for again here, since nothing else would.
            await main.catch(() => undefined);
            while (b === 'pending' && shown() && !run.signal.aborted) b = await compare();
          }
          at.landed = true;
          return b;
        })();
        const m = await main;
        // A refresh over a pair: the two change together when they can. Not once it is refused.
        if (!at.landed && !at.waits && typeof compared() === 'object') {
          const refused = new Promise<void>((done) => {
            at.refused = done;
          });
          await within(Promise.race([base, refused]), COMPARE_HOLD_MS);
        }
        at.value = m;
        publish();
        const b = await base;
        return { ...m, baseline: run.signal.aborted ? 'failed' : b };
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    },
  });

  // Past the lease a mounted panel's store data is not painted: it revalidates first (§4.5).
  const data = runKey === null ? null : (query.data ?? null);
  const leased = data !== null && fromStore(data) && (!sr.lease || data.scope !== sr.scope);
  const { refetch } = query;
  const isFetching = query.isFetching;
  useEffect(() => {
    if (leased && enabled && !isFetching) void refetch();
  }, [leased, enabled, isFetching, refetch]);
  // A same-key view that the held data no longer satisfies (Refresh now under an absolute
  // window: a new refresh epoch; the shell's refetch ran before this render's view): load again.
  // A load in flight for an older view (that refetch: it waits on the previous epoch's request) is
  // superseded at once, not awaited (#561): this view's request cancels the older one in the store,
  // so every click sends its own request and nothing is fetched again after the last answer. A
  // cold load (no data yet) is superseded alike, and so is an older load that ended with none.
  // TanStack's `cancelRefetch` cancels only a fetch of a query that holds data (a placeholder is
  // not held): without, the load in flight is cancelled first, then the run refetched.
  const behind = view !== null && data !== null && fromStore(data) && !store.fresh(view);
  const hasData = data !== null;
  const held = query.data !== undefined && !query.isPlaceholderData;
  useEffect(() => {
    if (!enabled || view === null) return;
    const q = queryOf(qc, key);
    const loading = q === undefined ? null : (LOADS.get(q) ?? null);
    const older = earlierLoad(loading, view) && (isFetching || !hasData);
    const stale = behind && (!isFetching || !sameLoad(loading, view));
    if (!older && !stale) return;
    if (held || !isFetching) void refetch({ cancelRefetch: true });
    else void qc.cancelQueries({ queryKey: key, exact: true }).then(() => refetch());
  }, [behind, hasData, held, view, enabled, isFetching, refetch, qc, key]);

  const rejection = query.isError && !isAbort(query.error) ? query.error : null;
  const serverMissing = useMemo(() => missingOf(rejection), [rejection]);
  const serverRefused = isApiError(rejection, 'queryTooLong');
  const blocked: PanelState | null =
    pre ?? (serverMissing !== null ? 'variable' : serverRefused ? 'refused' : null);
  const missing = pre === 'variable' ? hint : (serverMissing ?? NO_NAMES);
  const refusal: Refusal | null =
    pre === 'refused' ? refusedEarly : pre === null && serverRefused ? 'tooLong' : null;
  const error = blocked === null ? rejection : null;

  const diagnostics = useMemo(
    () =>
      isApiError(error, 'queryInvalid') && lang !== null
        ? // The server maps the position into the raw text (ADR-0021 §3): the identity.
          lang.diagnosticsOf(text, error, (i) => i, text)
        : NO_DIAGNOSTICS,
    [error, text, lang],
  );

  const outcome = leased ? null : data;
  useEffect(() => {
    shownRef.current = outcome === null ? null : { key: outcome.key, rank: outcome.rank ?? 1 };
  }, [outcome]);
  const { isPlaceholderData } = query;
  const question = useMemo(() => panelQuestion(key, range), [key, range]);
  const moved = !useAnswers(outcome, !isPlaceholderData, question) && outcome !== null;
  useEffect(() => {
    if (outcome === null) comparedRef.current = null;
    else if (!isPlaceholderData)
      comparedRef.current = { range, baselineMs, baseline: outcome.baseline };
  }, [outcome, isPlaceholderData, range, baselineMs]);
  const expanded =
    runKey === null
      ? null
      : query.isError
        ? isApiError(rejection)
          ? (rejection.detail.planned?.expanded ?? null)
          : null
        : outcome !== null && !query.isPlaceholderData && sameKey(outcome.key, runKey)
          ? outcome.planned.expanded
          : null;

  // A value that is in and waits only for its baseline is not loading (#828): a chart that follows
  // a refresh draws it now.
  const comparing =
    (outcome?.comparing === 'sent' || outcome?.comparing === 'waiting') && !isPlaceholderData;
  const fetching = query.isFetching && !comparing;
  // #69 Part 1 §4.5: the panel's range query at a shifted window (the comparison layers): in the
  // store's requests when the data on screen came from it (#819), else the panel's own request. Not by
  // whether the store admits the view now: the data on screen stays until the next refresh.
  const layerView = fromStore(outcome) ? sr.view : null;
  const runShifted = useCallback<RunAt>(
    async (w, signal) => {
      if (layerView !== null) {
        return layerSeries(store, layerView, w, signal, () => isShown(qc, key));
      }
      const r = await store.scheduler.exec(signal, (sig, priority) =>
        whenFree(
          sig,
          () => isShown(qc, key),
          () =>
            api.queryRange(
              tenant,
              {
                query: text,
                fromMs: w.fromMs,
                toMs: w.toMs,
                widthPx: widthPx ?? 0,
                vars: Object.fromEntries(sentPairs),
                rate: true,
                stepMs: stepMs ?? 0,
                ...(scrapeMs === undefined ? {} : { scrapeMs }),
                ...(topk === null ? {} : { rank: topk, rankFinite: finite }),
                priority,
              },
              sig,
            ),
        ),
      );
      const result = fromRange(r);
      return result.kind === 'series' ? result.series : [];
    },
    [
      stepMs,
      scrapeMs,
      sentPairs,
      store,
      layerView,
      api,
      tenant,
      text,
      widthPx,
      topk,
      finite,
      qc,
      key,
    ],
  );
  const runAt: RunAt | undefined =
    kind !== 'range' || stepMs === null || runKey === null ? undefined : runShifted;
  // The layers follow the data on screen to single requests and back, as its level does.
  const backed = layerView !== null;
  const runScope = useMemo(
    () =>
      runKey === null ? undefined : JSON.stringify([...runKey, refreshEpoch, sr.scope, backed]),
    [runKey, refreshEpoch, sr.scope, backed],
  );

  const storeState: PanelRun['store'] = sr.view === null ? 'off' : sr.backed ? 'held' : 'bypass';
  const rank = outcome?.rank ?? null;
  // The store's spans say nothing of a single request's answer (after a refusal, #811).
  const stale = sr.backed && fromStore(outcome) ? sr.stale : NO_STALE;
  return useMemo(
    () => ({
      text,
      blocked,
      missing,
      tooMany: block.tooMany,
      newerVariable: block.newer,
      badPattern: block.badPattern,
      emptyVariable: block.empty,
      longVariable: block.longest,
      refusal,
      ready: runKey !== null && blocked === null,
      outcome,
      error,
      diagnostics,
      fetching,
      stepMs,
      expanded,
      stream: null,
      moved,
      placeholder: false,
      retry: NO_RETRY,
      perStep: covers,
      store: storeState,
      rank,
      stale,
      ...(runAt === undefined ? {} : { runAt }),
      ...(runAt === undefined || runScope === undefined ? {} : { runScope }),
    }),
    [
      text,
      blocked,
      missing,
      block.tooMany,
      block.newer,
      block.badPattern,
      block.empty,
      block.longest,
      refusal,
      runKey,
      outcome,
      error,
      diagnostics,
      fetching,
      stepMs,
      covers,
      expanded,
      storeState,
      rank,
      stale,
      moved,
      runAt,
      runScope,
    ],
  );
}

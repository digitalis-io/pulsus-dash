/**
 * The run of one board LogQL panel (plan #67 §3.3, §4; ADR-0021 §2): the panel sends its raw text,
 * the board variables it references, the board window and its body width; nothing is planned here.
 * The saved vis picks the path (`logPanelPath`):
 *
 * - **Stream** (Auto, Logs): a `LogPager`, started while the panel is visible and kept while it is
 *   scrolled out unless its input or generation changes (T07-012, `streamInput`). The generation
 *   is `refreshEpoch.runSeq.driftSeq`: the shell's refresh, the editor's Run of the same text and
 *   drift's Run again are new pagers. The panel behind its open editor holds none.
 * - **Frame** (Bars, Line, Heatmap, Stat): one TanStack query under the panel key, as a PromQL
 *   panel's (the window epoch, the refresh, the preview sharing it), whose function is
 *   `fetchLogFrame`: a kind probe and, for Bars, the volume in parallel.
 *
 * The order, wrap, minimap, prettify, dedupe, Show, the patterns baseline and drift count are this
 * hook's state, never saved and not in the URL; all but drift start from the panel's saved display
 * (#298, #370, #372, #376) and follow it when a save changes it. The
 * language is loaded only for the diagnostics of an error. Main thread; no timers.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useApi } from '../app/providers';
import { useRangeStore } from '../data/useRangeStore';
import { useAnswers } from '../data/answered';
import { isShown } from '../data/isShown';
import { withTimeout } from '../data/requestTimeout';
import { whenFree } from '../data/whenFree';
import { isApiError } from '../api/types';
import { perStep } from '../data/perStep';
import { asOf } from '../vis/autovis';
import { barSteps, logGrid } from '../data/step';
import type { Diagnostic } from '../editor/lang/types';
import { firstPageError } from '../explore/logsRun';
import { useStepWidth } from '../explore/stepWidth';
import { refusalOf, type Refusal } from '../explore/useExploreRun';
import { useKeptEmpty } from '../logs/useKeptEmpty';
import { useLogPager, useLogPagerState } from '../logs/useLogPager';
import { BoardRunContext } from './boardRunContext';
import { useTimeContext } from '../state/useTimeContext';
import { logDisplay } from './logDisplay';
import { fetchLogFrame, logPanelPath, streamInput, streamMeta, type StreamRun } from './logPanel';
import { PENDING_KINDS } from './options';
import {
  panelIdleKey,
  panelQuestion,
  panelRunKey,
  sameExceptWindow,
  sameKey,
  type PanelOutcome,
  type PanelState,
  type PanelStream,
} from './panelRun';
import { NO_STALE, isAbort, missingOf, type PanelRun, type PanelRunInput } from './usePanelRun';
import { useQueryLanguage } from './useQueryLanguage';
import { variableBlock } from './variableBlock';
import { panelVars } from './variableRefs';

const NO_DIAGNOSTICS: readonly Diagnostic[] = Object.freeze([]);
const NO_NAMES: readonly string[] = Object.freeze([]);
const NO_RETRY = (): void => undefined;

export function useLogPanelRun(a: PanelRunInput, active: boolean): PanelRun {
  const api = useApi();
  const queryClient = useQueryClient();
  // The LogQL frame and its volume run through the page's one range scheduler (#304 §4.6). Each try
  // is bounded (`withTimeout`) from its start, and a refused one is asked for again while `shown`
  // (`whenFree`, #813).
  const scheduler = useRangeStore().scheduler;
  const scheduled = useMemo(() => {
    const send = <T>(
      s: AbortSignal | undefined,
      shown: () => boolean,
      one: (s: AbortSignal) => Promise<T>,
    ): Promise<T> => scheduler.exec(s, (sig) => whenFree(sig, shown, () => withTimeout(sig, one)));
    return (shown: () => boolean): Pick<typeof api, 'queryLogs' | 'queryVolume'> => ({
      queryLogs: (t, r, s) => send(s, shown, (sig) => api.queryLogs(t, r, sig)),
      queryVolume: (t, r, s) => send(s, shown, (sig) => api.queryVolume(t, r, sig)),
    });
  }, [api, scheduler]);
  const { vars, states, labels, timeReady } = useContext(BoardRunContext);
  // The panel's time: the board's, held across a tick while its request is in flight.
  const board = useTimeContext();
  const { window, refreshEpoch } = a.time ?? board;
  const { tenant, panel, text, enabled, widthPx, scrapeMs } = a;
  const minStepMs = a.minStepMs ?? 0;
  const settings = a.settings ?? '';
  const runSeq = a.runSeq ?? 0;
  const editing = a.editing ?? false;
  const { fromMs, toMs } = window;
  const { lang } = useQueryLanguage(active ? 'logql' : null);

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
                  : block.empty !== null && !block.loading
                    ? 'variableEmpty'
                    : null;
  // Nothing is sent while inactive, blocked, a variable loads (plan #289 §4.4) or before the
  // board's time is set (§4.6).
  const runnable = active && pre === null && !block.loading && timeReady;
  const path = logPanelPath(panel.vis.kind);
  const sentPairs = useMemo(() => panelVars(text, vars), [text, vars]);
  const sent = useMemo(() => Object.fromEntries(sentPairs), [sentPairs]);
  // The panel's least step and the query's data interval (ADR-0092): no member without them.
  const limits = useMemo(
    () => ({
      ...(minStepMs > 0 ? { minStepMs } : {}),
      ...(scrapeMs === undefined ? {} : { scrapeMs }),
    }),
    [minStepMs, scrapeMs],
  );
  const varsJson = useMemo(() => JSON.stringify(sentPairs), [sentPairs]);

  // The stream path (§3.3): order, wrap, minimap, prettify, dedupe, Show, the baseline and drift
  // are this panel's own, not saved (Q1). All but drift start from the saved display (#298, #370,
  // #372, #376); a changed saved value resets them.
  const display = logDisplay(panel.vis.options);
  const savedKey = [
    display.direction,
    display.wrap,
    display.minimap,
    display.prettify,
    display.dedupe,
    display.mode,
    display.patternBaseline,
  ].join('|');
  const [seen, setSeen] = useState(savedKey);
  const [dir, setDir] = useState<'backward' | 'forward'>(display.direction);
  const [wrap, setWrap] = useState(display.wrap);
  const [minimap, setMinimap] = useState(display.minimap);
  const [prettify, setPrettify] = useState(display.prettify);
  const [dedupe, setDedupe] = useState(display.dedupe);
  const [mode, setMode] = useState(display.mode);
  const [patternBaseline, setPatternBaseline] = useState(display.patternBaseline);
  if (seen !== savedKey) {
    setSeen(savedKey);
    setDir(display.direction);
    setWrap(display.wrap);
    setMinimap(display.minimap);
    setPrettify(display.prettify);
    setDedupe(display.dedupe);
    setMode(display.mode);
    setPatternBaseline(display.patternBaseline);
  }
  const { rowLabels, level } = display;
  const [driftSeq, setDriftSeq] = useState(0);
  const rerun = useCallback(() => {
    setDriftSeq((n) => n + 1);
  }, []);
  // An inactive run (another language's panel) takes no width (#652): the step's update while
  // rendering would run the panel's whole render again as its width arrives.
  const step = useStepWidth(window, active && timeReady ? widthPx : null, minStepMs);
  const streamPath = active && path === 'stream';
  const next = useMemo<StreamRun | null>(
    () =>
      !runnable || path !== 'stream' || step === null
        ? null
        : {
            input: {
              tenant,
              query: text,
              vars: sent,
              fromMs,
              toMs,
              widthPx: step.widthPx,
              ...limits,
              direction: dir,
            },
            generation: `${String(refreshEpoch)}.${String(runSeq)}.${String(driftSeq)}`,
          },
    [
      runnable,
      path,
      step,
      limits,
      tenant,
      text,
      sent,
      fromMs,
      toMs,
      dir,
      refreshEpoch,
      runSeq,
      driftSeq,
    ],
  );
  // The run held across renders (T07-012): set while rendering, every render; null disposes.
  const [held, setHeld] = useState<StreamRun | null>(null);
  const run = editing ? null : streamInput(enabled, held, next);
  if (run !== held) setHeld(run);
  const livePager = useLogPager(run?.input ?? null, api, run?.generation ?? '', enabled);
  const liveState = useLogPagerState(livePager);
  // The time range as written: a refresh keeps it (`data/answered.ts`).
  const range = `${board.search.from}|${board.search.to}|${board.timeZone}`;
  const asked = panelQuestion([tenant, panel.id, text, varsJson, scrapeMs], range);
  const { pager, state } = useKeptEmpty(
    livePager,
    liveState,
    runnable && path === 'stream' && !editing ? asked : null,
  );
  // A stream page in flight makes the panel busy, so a tick keeps its time (and its pager).
  const { busy: busyPanels } = useContext(BoardRunContext);
  const owner = useId();
  const pageInFlight =
    liveState !== null &&
    (liveState.head.status === 'loading' || liveState.tail.status === 'loading');
  const panelId = a.panel.id;
  useEffect(() => {
    busyPanels.report(panelId, owner, pageInFlight);
  }, [busyPanels, panelId, owner, pageInFlight]);
  useEffect(
    () => () => {
      busyPanels.report(panelId, owner, false);
    },
    [busyPanels, panelId, owner],
  );

  // The frame path (§3.3): the PromQL panel's key and options, `fetchLogFrame` as its function.
  // Bars have at most a step per 4 px of plot: the volume's always, a metric's when its windows grow
  // with the step (#849).
  const covers = a.perStep ?? perStep(text, 'logql');
  const few = path === 'logs-bars' && covers;
  const frameWidth = widthPx !== null && widthPx > 0 && few ? barSteps(widthPx) : widthPx;
  const stepMs =
    timeReady && frameWidth !== null && frameWidth > 0
      ? (logGrid(fromMs, toMs, frameWidth, minStepMs)?.stepMs ?? null)
      : null;
  const runKey = useMemo(
    () =>
      runnable && path !== 'stream' && stepMs !== null
        ? panelRunKey(
            tenant,
            panel.id,
            { text, vars: varsJson, scrapeMs },
            null,
            path,
            stepMs,
            { fromMs, toMs },
            null,
          )
        : null,
    [runnable, path, stepMs, tenant, panel.id, text, varsJson, scrapeMs, fromMs, toMs],
  );
  const key = useMemo(
    () => runKey ?? panelIdleKey(tenant, panel.id, text),
    [runKey, tenant, panel.id, text],
  );
  // Read by the query function: a width change within one step does not refetch.
  const widthRef = useRef({ frame: frameWidth, panel: widthPx });
  useLayoutEffect(() => {
    widthRef.current = { frame: frameWidth, panel: widthPx };
  });
  const query = useQuery({
    queryKey: key,
    enabled: enabled && runKey !== null,
    staleTime: Infinity,
    retry: false,
    structuralSharing: false,
    placeholderData: (prev: PanelOutcome | undefined, prevQuery) =>
      prevQuery !== undefined &&
      prevQuery.state.status !== 'error' &&
      sameExceptWindow(prevQuery.queryKey, key)
        ? prev
        : undefined,
    // Each request is bounded (`scheduled`): a stalled one settles as a `timeout` error.
    queryFn: async ({ signal, queryKey }): Promise<PanelOutcome> => {
      if (path === 'stream') throw new Error('panel: a frame run on the stream path');
      const width = widthRef.current;
      const o = await fetchLogFrame(
        scheduled(() => isShown(queryClient, queryKey)),
        tenant,
        { query: text, fromMs, toMs, widthPx: width.frame ?? 0, vars: sent, ...limits },
        path === 'logs-bars' ? barSteps(width.panel ?? 0) : null,
        signal,
      );
      return { key: queryKey, ...o, result: asOf(o.result, toMs, board.search.to === 'now') };
    },
  });

  const frameRejection =
    runKey !== null && query.isError && !isAbort(query.error) ? query.error : null;
  const rejection = streamPath ? firstPageError(state) : frameRejection;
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

  const outcome = runKey === null ? null : (query.data ?? null);
  const expanded = streamPath
    ? (streamMeta(state).planned?.expanded ?? null)
    : runKey === null
      ? null
      : query.isError
        ? isApiError(rejection)
          ? (rejection.detail.planned?.expanded ?? null)
          : null
        : outcome !== null && !query.isPlaceholderData && sameKey(outcome.key, runKey)
          ? outcome.planned.expanded
          : null;

  const stream = useMemo<PanelStream | null>(
    () =>
      streamPath
        ? {
            pager,
            state,
            wrap,
            rowLabels,
            level,
            setWrap,
            minimap,
            setMinimap,
            prettify,
            setPrettify,
            dedupe,
            setDedupe,
            mode,
            setMode,
            patternBaseline,
            setPatternBaseline,
            patternsApi: api,
            setDirection: setDir,
            rerun,
          }
        : null,
    [
      streamPath,
      pager,
      state,
      wrap,
      rowLabels,
      level,
      minimap,
      prettify,
      dedupe,
      mode,
      patternBaseline,
      api,
      rerun,
    ],
  );
  const ready = blocked === null && (streamPath ? next !== null : runKey !== null);
  const fetching = !streamPath && query.isFetching;
  const question = useMemo(() => panelQuestion(key, range), [key, range]);
  const moved = !useAnswers(outcome, !query.isPlaceholderData, question) && outcome !== null;
  const runStep = streamPath ? (step?.stepMs ?? null) : stepMs;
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
      ready,
      outcome,
      error,
      diagnostics,
      fetching,
      stepMs: runStep,
      expanded,
      stream,
      moved,
      placeholder: false,
      retry: NO_RETRY,
      perStep: covers,
      store: 'off' as const,
      rank: null,
      stale: NO_STALE,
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
      ready,
      outcome,
      error,
      diagnostics,
      fetching,
      runStep,
      covers,
      expanded,
      stream,
      moved,
    ],
  );
}

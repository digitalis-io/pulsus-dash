/**
 * Query › PromQL (SRF-027, SRF-029, SRF-030, SRF-031, SRF-082; T09 §4.9): metrics, labels, values and functions beside each
 * other, the query they write, and its result. The text in the address is the query; the lists are a reading of it and each
 * press an edit of it. A query without a metric doesn't run by itself: the metrics that fit are offered instead. The run is
 * `useExploreRun`; the page owns the order of runs and refusals (T09-015), the sort and the isolated series (D-ISO). The
 * rules covering the shown query (#647, ALR-040) are read only while it is the address's and drawn as a board panel's.
 */
import { useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import { useSessionTenant } from '../../../alerts/boardAlerts';
import { useExploreAlerts } from '../../../alerts/exploreAlerts';
import { ApiContext, useApi } from '../../../app/providers';
import { topBy, type RankBy } from '../../../boards/rank';
import { choicesOf, mostOf, shownOnPage, type Shown } from '../../../boards/shown';
import { ShownMenu } from '../../../charts/ShownMenu';
import { perStep } from '../../../data/perStep';
import { chartGrid } from '../../../data/step';
import type { PromQLEditorHandle } from '../../../editor/PromQLEditor';
import type { Diagnostic } from '../../../editor/lang/types';
import { marksTime } from '../../../engine/canvas2d/layout';
import { MAX_SERIES } from '../../../engine/canvas2d/limits';
import { earlierKey, highestLast, seriesOf } from '../../../explore/prom/several';
import {
  asksOf,
  Hand,
  isAlone,
  NOTHING,
  wholeOf,
  withQuery,
  withRaw,
} from '../../../explore/prom/asks';
import { filtersOf, isBlank, isWhole, reading } from '../../../explore/prom/asked';
import { FactStore } from '../../../explore/prom/facts';
import { gatedPromApi, listsOf, useMetricsNow, type PromScope } from '../../../explore/prom/reads';
import { cutAt, cutOf, gatherEdit, gatherWay, type GatherWay } from '../../../explore/prom/gather';
import { Previews } from '../../../explore/prom/usePreviews';
import { isFilled, isOfSeveral } from '../../../explore/prom/nowDrawn';
import { mainOf, useRuns } from '../../../explore/prom/useSeveral';
import { noteOf } from '../../../explore/prom/notes';
import { promName } from '../../../explore/saved/promName';
import { isApiError } from '../../../api/types';
import type { SavedQuerySpec } from '../../../api/savedQueries';
import { useLines } from '../../../explore/prom/useLines';
import { useDrawing } from '../../../explore/prom/useDrawing';
import { usePress, type PressedQuery } from '../../../explore/prom/usePress';
import { useDraft } from '../../../explore/query/draft';
import { PAGE_READS, ReadGate } from '../../../explore/query/readGate';
import { useTextQuery, type SetQuery } from '../../../explore/query/useTextQuery';
import { overQueryLimit } from '../../../explore/querySize';
import {
  nextSort,
  problemRows,
  seriesRows,
  shortNames,
  toggleIsolation,
  type SortColumn,
  type SortState,
} from '../../../explore/seriesRows';
import { outcomeText, seriesCount, seriesCounts } from '../../../explore/statusText';
import { useEditorModules } from '../../../explore/useEditorModules';
import { useElementWidth } from '../../../explore/useElementWidth';
import { runnable, type Refusal, type RunInputs } from '../../../explore/useExploreRun';
import { count, saidText, tq, whyNot } from '../../../i18n/messages.promPage';
import { tw } from '../../../i18n/messages.queryFrame';
import { t } from '../../../i18n/t';
import { InspectorHost } from '../../../inspector/host';
import type { InspectOrigin } from '../../../inspector/types';
import { LineActionsContext, type LineActions } from '../../../logs/lineActions';
import { usePoliteAnnouncer } from '../../../kit/announce';
import { Button } from '../../../kit/Button';
import { useNarrow } from '../../../explore/query/useNarrow';
import { ChipRow } from '../../../kit/Bar';
import { cx } from '../../../kit/cx';
import { SearchField } from '../../../kit/SearchField';
import { usePageTitle } from '../../../shell/PageTitle';
import { useShellRoute } from '../../../shell/useShellRoute';
import { readPromAsks, writePromAsks } from '../../../state/promParams';
import { usePromAsks } from '../../../state/usePromAsks';
import { useExploreFilters } from '../../../state/useExploreFilters';
import { useExploreParams } from '../../../state/useExploreParams';
import { useTimeContext } from '../../../state/useTimeContext';
import type { VisParam } from '../../../vis/autovis';
import { tilesInColour } from '../../../vis/distinctColours';
import { barchartModel } from '../../../vis/barchart';
import { canIsolate } from '../../../vis/framePlan';
import { isMadeUp } from '../../../vis/madeUp';
import { piePlan } from '../../../vis/pie';
import { useExploreAlertModel } from '../../board/AlertLayer';
import { focusRun } from '../browse/QueryActions';
import { ExplorerLayout } from '../browse/ExplorerLayout';
import { SlowRead, Stopped } from '../browse/ReadBars';
import frame from '../browse/frame.module.css';
import { useFolds, type StackHandle } from '../browse/Stack';
import { toSearch } from '../browse/traysContext';
import { useQueryKeys } from '../browse/useQueryKeys';
import { useFlat } from '../ExploreAlerts';
import { ExploreFilters } from '../ExploreFilters';
import { FieldActions } from '../logs/FieldActions';
import { QueryStatus, statusView } from '../QueryStatus';
import { rankChoice } from '../RankMenu';
import { ResultCard } from '../ResultCard';
import { MetricTiles } from './MetricTiles';
import { EarlierNote, type Beside } from './PageLines';
import { fitWords, NO_TILES, PromLists, type PromFit } from './PromLists';
import styles from './PromPage.module.css';
import { QueryLine } from './QueryLine';
import { SavedButton, SaveQueryButton } from '../saved/SavedButton';
import { nearList, nearSave, useSavedQueries } from '../saved/useSavedQueries';
import { useSave } from './useSave';

const readWhole = (search: URLSearchParams): string => wholeOf(readPromAsks([...search]));
/** The title that a panel of it would have: of what is drawn, if anything is. */
function nameOfSpec({ queries }: SavedQuerySpec): string {
  const drawn = queries.filter((x) => x.hidden !== true);
  return promName((drawn.length === 0 ? queries : drawn).map((x) => x.text));
}
const NO_DIAGNOSTICS: readonly Diagnostic[] = Object.freeze([]);
/** The series table begins with the highest now. */
const HIGHEST_NOW: SortState = { column: 'last', direction: 'descending' };
const NO_FIT: PromFit = {
  tiles: NO_TILES,
  n: 0,
  total: 0,
  isKnown: false,
  empties: null,
};

/** The lists that fold. */
const LISTS = ['metric', 'label', 'value'] as const;

export function PromPage(): JSX.Element {
  const api = useApi();
  const gated = useMemo(() => gatedPromApi(api, new ReadGate(PAGE_READS)), [api]);
  return (
    <ApiContext.Provider value={gated}>
      <PromView />
    </ApiContext.Provider>
  );
}

/** What a text asks to run: `no` with a selector of everything, `asked` when it has no metric. */
function runsBy(text: string): 'itself' | 'asked' | 'no' {
  const r = reading(text);
  return isWhole(r) ? 'itself' : isBlank(r) ? 'no' : 'asked';
}

function PromView(): JSX.Element {
  usePageTitle(t('explore.metrics.title'));
  const api = useApi();
  const queryClient = useQueryClient();
  const { tenant } = useShellRoute();
  const time = useTimeContext();
  const { window: win, dispatch, anchorMs, refreshEpoch, search, rest, timeZone } = time;
  const { params, set } = useExploreParams();
  const { asks, saved, set: setAsks } = usePromAsks();
  const { queries } = asks;
  // The board's label filters, which the server applies to every selector (#193, T25-010).
  const exploreFilters = useExploreFilters();
  // The query in hand: the lists, the functions and the field are about it.
  const [inHand] = useState(() => new Hand());
  const whole = useMemo(() => wholeOf(asks), [asks]);
  const hand = useSyncExternalStore(inHand.subscribe, () => inHand.at(whole));
  const mine = queries[hand];
  const q = mine?.text ?? '';
  const rate = mine?.raw !== true;
  // Of the chart, whose lines have letters then; one that has nothing yet doesn't count.
  const isSeveral = isOfSeveral(queries);
  const main = mainOf(queries, hand);

  const editorRef = useRef<PromQLEditorHandle>(null);
  const runButtonRef = useRef<HTMLButtonElement>(null);
  const statusId = useId();
  const stack = useRef<StackHandle>(null);
  const box = useRef<HTMLInputElement>(null);
  const folds = useFolds(LISTS);
  const narrow = useNarrow();
  const [sheet, setSheet] = useState(false);
  const [left, setLeft] = useState<HTMLElement | null>(null);
  const [top, setTop] = useState<HTMLElement | null>(null);
  const setWhole = useCallback<SetQuery>(
    ({ q: whole, saved: of }, o) => {
      setAsks(asksOf(whole), of, o);
    },
    [setAsks],
  );
  const query = useTextQuery(whole, saved, setWhole, editorRef, tenant, inHand, readWhole);
  const { draft, act, amend, settle, change } = query;
  const pressed = useMemo<PressedQuery>(
    () => ({
      ...query,
      change: (text, c) => {
        settle();
        return change(text, c);
      },
      add: (text) => act((w) => wholeOf(withQuery(asksOf(w), { text }))),
    }),
    [query, act, settle, change],
  );

  // The window the reads are asked for, kept current: they read it when they begin, never while rendering.
  const winRef = useRef(win);
  useEffect(() => {
    winRef.current = win;
  }, [win]);
  const range = `${search.from}|${search.to}|${timeZone}`;
  const { filters } = exploreFilters;
  const [previews] = useState(() => new Previews());
  const scope = useMemo<PromScope>(
    () => ({
      api,
      queryClient,
      tenant,
      range,
      window: () => winRef.current,
      lists: listsOf(api, { queryClient, tenant }),
      filters,
      facts: new FactStore(),
      previews,
    }),
    [api, queryClient, tenant, range, filters, previews],
  );
  const press = usePress(scope, pressed, rate);

  // --- the run ---

  const modules = useEditorModules();
  const [chartRef, widthPx] = useElementWidth<HTMLDivElement>();
  // A query without a metric runs only when somebody asks for it.
  const [asked, setAsked] = useState<readonly string[]>([]);
  const by = useMemo(() => runsBy(q), [q]);
  const ofEach = useMemo(
    () =>
      queries.map((x) => {
        const { text } = x;
        const how = runsBy(text);
        return (
          !x.hidden &&
          isFilled(x) &&
          (how === 'itself' || (how === 'asked' && asked.includes(text)))
        );
      }),
    [queries, asked],
  );
  const runs = ofEach[hand] === true;
  const isAny = ofEach.includes(true);
  // One step for all of them.
  const bars =
    params.vis === 'bars' &&
    isAny &&
    queries.every(({ text }, i) => ofEach[i] !== true || perStep(text, 'promql'));
  const stepMs =
    widthPx === null ? null : (chartGrid(win.fromMs, win.toMs, widthPx, bars)?.stepMs ?? null);
  // The field is final: the editor, or the fallback text area when the editor failed.
  const editorReady = modules.editor !== null || modules.editorFailed;
  // An import failed (#147): the run is degraded, so it needs no language. Not before the field is
  // final: the URL query does not run while a later editor may still mount (M2).
  const degraded = modules.failed && editorReady;
  const inputs = useMemo<RunInputs>(
    () => ({ lang: modules.lang, degraded, stepMs, rate, bars }),
    [modules.lang, degraded, stepMs, rate, bars],
  );
  const loaded = editorReady && (modules.lang !== null || degraded);
  const runReady = isAny ? editorReady && runnable(inputs) : loaded;
  const howMany = shownOnPage(params.vis, params.shown);
  const each = useRuns({
    tenant,
    queries,
    runs: ofEach,
    inputs,
    widthPx,
    window: win,
    toNow: search.to === 'now',
    range,
    anchorMs,
    epoch: refreshEpoch,
    filters,
    vis: isSeveral && params.vis === 'heatmap' ? 'auto' : params.vis,
    rankBy: params.rank,
    most: mostOf(howMany) ?? MAX_SERIES,
    asRange: howMany === 'range',
    lines: isSeveral,
  });
  const run = each[hand] ?? each[0];
  const mainRun = each[main] ?? each[0];
  const ran = ofEach[main] === true ? (queries[main]?.text ?? '') : '';

  const dirty = useDraft(draft, (d) => d !== q);
  const draftOver = useDraft(draft, (d) => d !== q && overQueryLimit(d));
  const draftBy = useDraft(draft, runsBy);
  const closing = useDraft(draft, (d) =>
    d === q && run.error === null ? '' : (reading(d).closing ?? ''),
  );
  const [runRefusal, setRunRefusal] = useState<Refusal | 'blank' | null>(null);
  const [sort, setSort] = useState<SortState>(HIGHEST_NOW);
  // One query alone has the keys of A: a line that is shown alone is so only while they mean the same query.
  const keysOf = isSeveral ? 'A' : (queries[main]?.letter ?? 'A');
  const [isolated, setIsolated] = useState<{ readonly key: string; readonly of: string } | null>(
    null,
  );
  const isolatedKey = isolated?.of === keysOf ? isolated.key : null;
  const { stop } = press;
  const onDraft = useCallback(
    (text: string) => {
      draft.set(text);
      setRunRefusal(null);
    },
    [draft],
  );
  const { run: runText, undo, redo } = query;
  const onRun = useCallback(() => {
    const d = draft.get();
    stop();
    setRunRefusal(null);
    if (d.trim() === '') {
      runText('');
      return;
    }
    if (overQueryLimit(d)) {
      setRunRefusal('queryTooLarge');
      return;
    }
    const kind = runsBy(d);
    if (kind === 'no') {
      setRunRefusal('blank');
      return;
    }
    // Only a key can reach this while not ready (the button is disabled): the status says why.
    if (!runReady) return;
    if (kind === 'asked') setAsked((all) => (all.includes(d) ? all : [...all, d].slice(-20)));
    if (d !== q) runText(d);
    else if (kind !== 'asked' || asked.includes(d))
      for (const r of each) if (r.kind !== null) r.rerun();
  }, [draft, runText, runReady, q, each, stop, asked]);

  const editor = modules.editor;
  const source = useMemo(() => {
    if (editor === null) return null;
    const window = () => winRef.current;
    // eslint-disable-next-line react-hooks/refs -- `window` runs on lookups, not during render
    return editor.createPromSource({ api, queryClient, tenant, window });
  }, [editor, api, queryClient, tenant]);
  const onEscape = useCallback(() => {
    focusRun(runButtonRef);
  }, []);
  // The Inspector closes when Explore runs another query (T25-012); ✎ focuses the editor (T25-015).
  const originKey = useCallback(() => queries.map((x) => x.text).join('\n'), [queries]);
  const onEditQuery = useCallback(() => {
    editorRef.current?.focus();
  }, []);
  const onNarrow = useCallback(() => {
    dispatch({ type: 'zoom', dir: 'in' });
  }, [dispatch]);
  const onVis = useCallback(
    (vis: VisParam) => {
      set({ vis }, { replace: true });
    },
    [set],
  );
  const onServerRate = useCallback(() => {
    amend((w) => {
      const a = asksOf(w);
      const at = Math.min(inHand.get(), a.queries.length - 1);
      return wholeOf(withRaw(a, at));
    });
  }, [amend, inHand]);
  const onRank = useCallback(
    (rank: RankBy) => {
      set({ rank }, { replace: true });
    },
    [set],
  );
  const onShown = useCallback(
    (shown: Shown) => {
      set({ shown }, { replace: true });
    },
    [set],
  );
  const onSort = useCallback((column: SortColumn) => {
    setSort((s) => nextSort(s, column));
  }, []);

  // --- the result ---

  const metrics = useMetricsNow(scope);
  const saidUnit = useCallback((name: string) => metrics.listed(name)?.unit ?? '', [metrics]);
  const { cmp, line } = asks;
  const drawing = useDrawing({
    tenant,
    queries,
    each,
    runs: ofEach,
    main,
    vis: params.vis,
    saidUnit,
    isolatedKey,
    window: win,
    range,
    filters,
    cmp,
    line,
  });
  const {
    merged,
    whole: total,
    auto,
    vis,
    units,
    formats,
    plan,
    colours,
    highest,
    earlier,
    missing,
  } = drawing;
  const { shown } = drawing;
  const { text: live, announce } = usePoliteAnnouncer();
  const { stop: stopPress } = press;
  const onStart = useCallback(() => {
    stopPress();
    setRunRefusal(null);
  }, [stopPress]);
  const toBox = useCallback(() => {
    box.current?.focus();
  }, []);
  const toMetrics = useCallback(() => {
    // With little room the lists are out of sight.
    if (narrow) box.current?.focus();
    else toSearch(document.body, 'metric');
  }, [narrow]);
  const { onHand, onOut, onHide, onMore, isFull } = useLines({
    query,
    hand,
    inHand,
    queries,
    editor: editorRef,
    toMetrics,
    onStart,
    announce,
  });
  const setBeside = useCallback<Beside['set']>(
    (a) => {
      act((w) => wholeOf({ ...asksOf(w), ...a }));
    },
    [act],
  );
  // The pie's plan (#175): its guard may draw it as bars, with the notice.
  const pie = useMemo(() => {
    if (vis !== 'pie' || shown === null || shown.result.kind === 'string') return null;
    return piePlan(shown.result, {
      title: t('explore.result.title'),
      unit: units.value,
      options: undefined,
      thresholds: null,
      legendFormat: null,
    });
  }, [vis, shown, units]);
  // The bar chart's model (#173 Part 3b §4.4): Explore has no options, thresholds or baseline.
  const model = useMemo(() => {
    if (pie?.kind === 'bars') return pie.model;
    if (vis !== 'barchart' || shown === null || shown.result.kind === 'string') return null;
    return barchartModel(shown.result, {
      title: t('explore.result.title'),
      unit: units.value,
      options: undefined,
      thresholds: null,
    });
  }, [vis, shown, pie, units]);
  // The rules covering the shown query (#647 §4.1): read only while the displayed result is the
  // URL query's and the chart has a time axis (#856); typing writes the draft only.
  const tenantInfo = useSessionTenant(tenant);
  // Bound to the run: only the current key's settled answer (its text, window and run) in 2D.
  const [flat, onView3d] = useFlat();
  // An answer without series is still the query's (#888): its rules are listed, on no chart.
  const kind =
    plan !== null && (plan.data !== null || plan.notice === 'noData') ? plan.spec.kind : undefined;
  // On a chart of several queries nobody could tell whose alert is drawn: the badge has the rules of the one in hand.
  const timed = flat && !isSeveral && kind !== undefined && marksTime(kind);
  const alerts = useExploreAlerts(
    tenantInfo,
    'promql',
    mainRun.current ? (mainRun.shown?.text ?? null) : null,
    ran,
    timed,
  );
  const alertModel = useExploreAlertModel(
    alerts.rules,
    plan?.spec?.unit ?? null,
    shown?.result ?? null,
    timed,
  );
  // T27-009 (c): a line's problem series lead the table's ties and show ⚠.
  const problem = kind === 'line' ? alertModel?.problemKeys : undefined;
  const rows = useMemo(() => {
    if (shown === null) return [];
    const parts =
      pie?.kind === 'pie'
        ? pie.model.all
        : plan?.spec != null && plan.data?.kind === 'stats'
          ? tilesInColour(plan.spec, plan.data)
          : (model?.all ?? []);
    if (merged !== null && shown.result.kind === 'series') {
      const marks =
        parts.length > 0 || (vis !== 'line' && vis !== 'bars')
          ? parts
          : shown.result.series.map(({ key, labels }) => {
              const colourIndex = merged.colours.get(key);
              return { key, labels, ...(colourIndex === undefined ? {} : { colourIndex }) };
            });
      const named = seriesRows(shown.result, null, marks).map((r) => {
        const short = merged.short.get(r.key);
        return short === undefined ? r : { ...r, short };
      });
      return problemRows(named, sort, undefined);
    }
    const inColour =
      parts.length > 0 || colours === null || shown.result.kind !== 'series'
        ? parts
        : shown.result.series.map(({ key, labels }) => {
            const colourIndex = colours.get(key);
            return { key, labels, ...(colourIndex === undefined ? {} : { colourIndex }) };
          });
    const mine = shortNames(seriesRows(shown.result, null, inColour), shown.result);
    return problemRows(mine, sort, problem);
  }, [shown, sort, problem, pie, model, merged, vis, plan, colours]);
  const isolatable = shown !== null && canIsolate(vis, shown.result);
  const onIsolate = useMemo(
    () =>
      isolatable
        ? (key: string) => {
            const next = toggleIsolation(isolatedKey, key);
            setIsolated(next === null ? null : { key: next, of: keysOf });
          }
        : null,
    [isolatable, isolatedKey, keysOf],
  );
  // Of the answer to its text: another text may have been of another unit.
  const last = useMemo(
    () => (run.shown?.text === q ? highestLast(seriesOf(run.shown.result)) : null),
    [run.shown, q],
  );
  const drawn = useMemo(() => {
    const o = run.shown;
    return o === null ? null : { text: o.text, rateApplied: o.planned.rateApplied };
  }, [run.shown]);

  // --- what is said ---

  const lang = modules.lang;
  const runError = run.error;
  // The server maps PulsusDB's position to the raw text (ADR-0021 §3): the mapping is the identity.
  const diagnostics = useMemo(
    () =>
      !dirty && runError !== null && lang !== null
        ? lang.diagnosticsOf(q, runError, (i) => i, q)
        : NO_DIAGNOSTICS,
    [dirty, runError, lang, q],
  );
  const view = statusView({
    runRefusal: runRefusal === 'blank' ? null : runRefusal,
    draftOver,
    runReady,
    editorLoaded: editorReady && runs,
    run,
    diagnostics,
  });
  const [fit, setFit] = useState<PromFit>(NO_FIT);
  const { notice } = press;
  const seenFit = useRef('');
  useEffect(() => {
    const words = fit.total === 0 || !fit.isKnown ? '' : fitWords(fit);
    // The first list isn't news.
    if (seenFit.current !== '' && seenFit.current !== words && words !== '') announce(words);
    seenFit.current = words;
  }, [fit, announce]);

  /** The letter of the query whose line the Inspector is about. */
  const inspected = useRef<string | null>(null);
  /** That query; null: a line of an earlier time. */
  const queryOf = useCallback(
    (key: string): InspectOrigin['query'] => {
      if (earlier.series.some((s) => earlierKey(s.key) === key)) return null;
      if (isMadeUp(merged?.lines.get(key)?.raw ?? key)) return null;
      const of = queries[merged?.lines.get(key)?.at ?? main];
      inspected.current = of?.letter ?? null;
      return { lang: 'promql', text: of?.text ?? '' };
    },
    [merged, queries, earlier.series, main],
  );
  // The Inspector's Only and Not on a label of a line (T25 §4.3): a filter in the text, as from the Values list.
  const { press: pressNow } = press;
  const lineActions = useMemo<LineActions>(
    () => ({
      Buttons: FieldActions,
      ofSeries: true,
      fieldAt: () => null,
      filter: ({ name: label }, value, not) => {
        // The query of the line, which may not be the one in hand.
        const found = queries.findIndex((x) => x.letter === inspected.current);
        const at = found < 0 ? hand : found;
        onHand(at);
        pressNow((r) => {
          const asked = filtersOf(r.selectors).get(label);
          const edit = { do: 'value', label, value, not, on: true } as const;
          const isAlone =
            asked === undefined ||
            not ||
            (asked.is.join('\n') === value && asked.other.length === 0);
          // Only this one: whatever else was asked of the label goes.
          return isAlone ? [edit] : [{ do: 'clearLabel', label }, edit];
        }, queries[at]?.text);
      },
    }),
    [pressNow, onHand, queries, hand],
  );

  // --- more series than are shown ---

  const drawnQueries = drawing.now.queries;
  const at = cutAt(drawnQueries, hand);
  const cutText = queries[at]?.text ?? '';
  // What the source refuses to give whole it may still put together.
  const isTooMuch = isApiError(run.error) && run.error.kind === 'tooBroad' && !dirty;
  // The button goes once all are put together: the focus goes to what takes that back.
  const undoRef = useRef<HTMLButtonElement>(null);
  /** The text of its press, until that is over. */
  const toUndo = useRef<string | null>(null);
  useEffect(() => {
    if (toUndo.current === null) return;
    if (query.now() === toUndo.current) {
      // It changed nothing.
      if (!press.waits) toUndo.current = null;
      return;
    }
    if (undoRef.current?.disabled !== false) return;
    toUndo.current = null;
    const now = document.activeElement;
    // Who has gone on meanwhile stays there.
    if (now === null || now === document.body || now.matches('[data-gather] *'))
      undoRef.current.focus();
  });
  const onGather = useCallback(
    (at: number, text: string, way: GatherWay) => {
      onHand(at);
      toUndo.current = query.now();
      pressNow([gatherEdit(way)], text);
    },
    [onHand, query, pressNow],
  );
  const gatherButton = (at: number, text: string) => {
    const way = gatherWay(reading(text), metrics);
    const words = tq(`top.${way}`);
    return (
      <span data-gather="">
        <Button
          onPress={() => {
            onGather(at, text, way);
          }}
        >
          {isSeveral ? tq('top.of', { words, letter: queries[at]?.letter ?? '' }) : words}
        </Button>
      </span>
    );
  };
  // A refresh of what shows goes on quietly.
  const over = total.stopped ? (
    <Stopped
      old={total.old === null ? '' : tw(total.old === 'all' ? 'stopped.old' : 'stopped.old.some')}
      onAgain={total.rerun}
    />
  ) : total.fetching && !total.answers ? (
    <SlowRead
      key={`${whole} ${range}`}
      more={total.inParts ? tq('slow.parts') : ''}
      onStop={total.stop}
    />
  ) : null;
  const outcomes = drawnQueries.flatMap((x) => x.shown ?? []);
  const counted = seriesCount(outcomes);
  const counts = seriesCounts(outcomes);
  // Without a choice made, more than so many are cut, and of fewer all show.
  const choices = choicesOf(vis);
  const mainText = queries[main]?.text ?? '';
  const ownTop = rankChoice({
    kind: params.vis,
    text: mainText,
    value: params.rank,
    planned: shown?.text === mainText ? shown.planned.rank : undefined,
    onChange: onRank,
  });
  const shownMenu = choices.length > 0 && counts.n > 1 && (
    <ShownMenu
      value={params.shown !== undefined || counts.isCut ? howMany : 'all'}
      n={counts.n}
      drawn={counts.drawn}
      atLeast={counts.atLeast}
      each={outcomes.length > 1}
      by={cutOf(drawnQueries[at])?.by ?? topBy(params.vis, params.rank)}
      choices={choices}
      {...(ownTop ?? {})}
      onChange={onShown}
    />
  );

  const pairsOf = useCallback((w: string) => writePromAsks(rest, asksOf(w)), [rest]);
  const savedQueries = useSavedQueries({
    lang: 'promql',
    tenant,
    saved,
    names: query.names,
    settle,
    dirty,
    pairsOf,
    nameOf: nameOfSpec,
    onOpen: onStart,
  });
  const isTyped = useDraft(draft, (d) => d.trim() !== '');
  const save = useSave({
    tenant,
    asks,
    hand,
    drawing,
    vis: params.vis,
    rank: params.rank,
    shown: params.shown,
    sort,
    filters,
    inspected,
    announce,
  });

  // --- the search over all lists, and the actions ---

  const [all, setAll] = useState('');
  /** Clear begins anew: the lists forget what was in hand. */
  const [cleared, setCleared] = useState(0);
  const onClear = () => {
    stop();
    setAll('');
    setRunRefusal(null);
    setCleared((n) => n + 1);
    query.clear(wholeOf(NOTHING));
  };
  // A press that waits is what was done last: Undo takes that back, and Redo has nothing after it.
  const onUndo = useCallback(() => {
    if (!stop()) undo();
  }, [stop, undo]);
  const onRedo = useCallback(() => {
    if (!stop()) redo();
  }, [stop, redo]);

  const undoNow = query.canUndo || dirty || press.waits ? onUndo : null;
  useQueryKeys({ box, onUndo: undoNow, onRedo, onFold: folds.turnAll });

  const empty = isAlone(queries) && q.trim() === '';
  const own = run.shown?.result;
  const isEmpty = !dirty && own?.kind === 'series' && own.series.length === 0;
  const notes = drawing.now.queries.map((x) => noteOf(x, each[x.at] ?? run));
  const handNote = isSeveral && !dirty && run.error === null && runs ? (notes[hand] ?? null) : null;
  const said = notice === null ? null : notice.no !== null ? whyNot(notice.no) : null;
  const canRun =
    dirty || by === 'asked'
      ? {
          label:
            draftBy === 'asked' && fit.isKnown && fit.total > 0
              ? fit.n === 1
                ? tq('run.metrics.one')
                : tq('run.metrics', { n: count(fit.n) })
              : t('explore.query.run'),
        }
      : null;
  // Waiting for the chart's size takes no time that anybody sees.
  const hasStatus = !['none', 'ok', 'waiting'].includes(view.kind);
  const status = (
    <>
      {hasStatus && <QueryStatus view={view} onNarrow={onNarrow} />}
      {isTooMuch && view.kind === 'error' && gatherButton(hand, q)}
      {runRefusal === 'blank' && <p role="alert">{tq('blank')}</p>}
      {closing !== '' && (notice?.no === 'error' || view.kind === 'error') && (
        <Button
          onPress={() => {
            runText(draft.get() + closing);
          }}
        >
          {tq('close')}
        </Button>
      )}
      {said !== null && (
        <p role="alert" data-prom-notice="">
          {said}
        </p>
      )}
      {notice !== null && notice.said.length > 0 && (
        <p role="status" data-prom-notice="">
          {notice.said.map(saidText).join(' ')}{' '}
          {notice.steps > 0 && (
            <button
              type="button"
              className={cx(styles['undoWord'])}
              onClick={() => {
                stop();
                undo(notice.steps);
              }}
            >
              {tq('undo')}
            </button>
          )}
        </p>
      )}
      {isEmpty && fit.empties !== null && (
        <p role="status">{tq('result.empties', { ...fit.empties, n: count(fit.empties.n) })}</p>
      )}
      {handNote !== null && <p role="status">{handNote.text}</p>}
      {vis === 'line' && cmp !== null && (
        <EarlierNote
          cmp={cmp}
          earlier={earlier}
          missing={missing}
          queries={queries}
          asked={`${whole} ${range}`}
        />
      )}
      {press.waits && (
        <p role="status" className={cx(styles['later'])}>
          {tq('waits')}
        </p>
      )}
      {save.said}
    </>
  );

  return (
    // Around the Inspector too: it filters by the labels of its line.
    <LineActionsContext.Provider value={lineActions}>
      <InspectorHost
        surface="explore"
        filters={filters}
        originKey={originKey}
        onEditQuery={onEditQuery}
        {...(save.onInspectorAlert === null ? {} : { onCreateAlert: save.onInspectorAlert })}
      >
        <ExplorerLayout
          page="metrics"
          of={tenant}
          given={<ExploreFilters state={exploreFilters} />}
          title={t('explore.query.title')}
          asked={
            <ChipRow>
              <div ref={setTop} className={cx(styles['top'])} />
              <SearchField
                ref={box}
                isWide
                aria-label={tq('all')}
                placeholder={tq('all')}
                value={all}
                data-query-search=""
                onChange={setAll}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === 'ArrowDown' || e.key === 'Enter') {
                    if (narrow) setSheet(true);
                    else stack.current?.into();
                  } else if (e.key === 'Escape' && all !== '') setAll('');
                  else return;
                  e.preventDefault();
                  e.stopPropagation();
                }}
                after={
                  <kbd className={cx(frame['key'])} aria-hidden="true">
                    /
                  </kbd>
                }
              />
            </ChipRow>
          }
          actions={{
            onUndo: undoNow,
            undoRef,
            onClear: empty && !dirty && cmp === null && line === null ? null : onClear,
            saved: (
              <SavedButton
                buttonRef={savedQueries.listRef}
                onPress={savedQueries.onList}
                onNear={nearList}
              />
            ),
            save: savedQueries.onSave !== null && (
              <SaveQueryButton
                buttonRef={savedQueries.saveRef}
                onPress={savedQueries.onSave}
                onNear={nearSave}
                isDisabled={empty && !isTyped}
              />
            ),
            alert: save.alert,
            run: {
              on: onRun,
              isReady: canRun !== null && runReady,
              describedBy: statusId,
              ref: runButtonRef,
              ...(canRun === null ? {} : { label: canRun.label }),
            },
          }}
          query={
            <QueryLine
              modules={modules}
              q={query.value}
              source={source}
              diagnostics={diagnostics}
              onDraft={onDraft}
              onRun={onRun}
              onEscape={onEscape}
              statusId={statusId}
              isReady={runReady}
              status={status}
              editorRef={editorRef}
              over={savedQueries.line}
              lines={{
                hand,
                isAlone: isAlone(queries),
                queries: queries.map((x, i) => ({ ...x, note: notes[i] ?? null })),
                onHand,
                onOut,
                onHide,
                onAdd: isFull
                  ? null
                  : (byKey) => {
                      onMore(null, byKey);
                    },
                onCopy: isFull ? null : onMore,
              }}
            />
          }
          pick={{
            label: tq('lists'),
            isOpen: sheet,
            onOpenChange: setSheet,
            lists: <div ref={setLeft} className={cx(frame['slot'])} />,
          }}
          beside={
            <>
              <PromLists
                key={`${tenant} ${cleared}`}
                scope={scope}
                query={query}
                press={press}
                queries={queries}
                hand={hand}
                onOut={onOut}
                beside={{ cmp, line, set: setBeside, vis, isForAll: isSeveral }}
                all={all}
                onAll={setAll}
                rate={rate}
                drawn={drawn}
                onServerRate={onServerRate}
                last={last}
                highest={highest}
                onEdit={onEditQuery}
                onFit={setFit}
                left={left}
                top={top}
                folds={folds}
                stack={stack}
                toSearch={toBox}
              />
              <p aria-live="polite" className={cx(styles['srOnly'])}>
                {live}
              </p>
              {save.dialog}
              {savedQueries.dialog}
            </>
          }
        >
          {isAny ? (
            // Keyed by tenant (T25 §8): a tenant change on this route gets a new chart, canvas and
            // engine frame, so no mark or selection of the last tenant is ever drawn in this one.
            <ResultCard
              key={tenant}
              q={queries[main]?.text ?? ''}
              params={params}
              run={total}
              shown={shown}
              auto={auto}
              vis={vis}
              plan={plan}
              model={model}
              pie={pie?.kind === 'pie' ? pie.model : null}
              notice={pie?.kind === 'bars' ? pie.notice : null}
              rows={rows}
              units={units}
              alerts={alerts}
              alertModel={alertModel}
              onView3d={onView3d}
              sort={sort}
              onSort={onSort}
              isolatedKey={isolatedKey}
              onIsolate={onIsolate}
              onVis={onVis}
              onRank={onRank}
              onNarrow={onNarrow}
              chartRef={chartRef}
              tools={save.board}
              over={over}
              shownMenu={shownMenu}
              top={cutOf(drawnQueries[at])}
              gather={at < 0 ? null : gatherButton(at, cutText)}
              counted={counted}
              status={
                isSeveral
                  ? total.shown === null
                    ? null
                    : outcomeText(total.shown, counted)
                  : main !== hand && total.shown !== null
                    ? outcomeText(total.shown)
                    : view.kind === 'ok'
                      ? view.text
                      : null
              }
              merged={merged}
              formats={formats}
              queryOf={queryOf}
            />
          ) : queries.some((x) => x.hidden && isFilled(x)) ? (
            <p className={cx(styles['allHidden'])} role="status">
              {tq('query.allHidden')}
            </p>
          ) : (
            <MetricTiles
              metrics={fit.tiles.metrics}
              fit={fit.tiles.n}
              previews={previews}
              onChoose={(m) => {
                press.press([{ do: 'metric', name: m.name }]);
                setAll('');
              }}
            />
          )}
        </ExplorerLayout>
      </InspectorHost>
    </LineActionsContext.Provider>
  );
}

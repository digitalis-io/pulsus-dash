/**
 * Query › PromQL (SRF-027, SRF-029, SRF-030, SRF-031, SRF-082; T09 §4.9): metrics, labels, values and functions beside each
 * other, the query they write, and its result. The text in the address is the query; the lists are a reading of it and each
 * press an edit of it. A query without a metric doesn't run by itself: the metrics that fit are offered instead. The run is
 * `useExploreRun`; the page owns the order of runs and refusals (T09-015), the sort and the isolated series (D-ISO). The
 * rules covering the shown query (#647, ALR-040) are read only while it is the address's and drawn as a board panel's.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { useSessionTenant } from '../../../alerts/boardAlerts';
import type { ExplorePrefill } from '../../../alerts/draft';
import { useExploreAlerts } from '../../../alerts/exploreAlerts';
import {
  prefillWithSeed,
  seedFromInspect,
  seriesValuesOf,
  type AlertSeed,
} from '../../../alerts/seed';
import { useCan } from '../../../app/can';
import { ApiContext, useApi } from '../../../app/providers';
import type { NewPanel } from '../../../boards/addPanel';
import type { RankBy } from '../../../boards/rank';
import { perStep } from '../../../data/perStep';
import { chartGrid } from '../../../data/step';
import type { PromQLEditorHandle } from '../../../editor/PromQLEditor';
import type { Diagnostic } from '../../../editor/lang/types';
import { marksTime } from '../../../engine/canvas2d/layout';
import { filtersOf, isBlank, isWhole, reading } from '../../../explore/prom/asked';
import { FactStore } from '../../../explore/prom/facts';
import { gatedPromApi, type PromScope } from '../../../explore/prom/reads';
import { Previews } from '../../../explore/prom/usePreviews';
import { useMetricsNow, usePress } from '../../../explore/prom/usePress';
import { panelOf } from '../../../explore/prom/toPanel';
import { drawnUnits } from '../../../explore/prom/valueUnit';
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
import { useEditorModules } from '../../../explore/useEditorModules';
import { useElementWidth } from '../../../explore/useElementWidth';
import {
  runnable,
  STRING_PLAN,
  useExploreRun,
  type Refusal,
  type RunInputs,
} from '../../../explore/useExploreRun';
import { tb } from '../../../i18n/messages.addToBoard';
import { count, saidText, tq, whyNot } from '../../../i18n/messages.promPage';
import { t } from '../../../i18n/t';
import { InspectorHost } from '../../../inspector/host';
import type { InspectRequest } from '../../../inspector/types';
import { LineActionsContext, type LineActions } from '../../../logs/lineActions';
import { usePoliteAnnouncer } from '../../../kit/announce';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { inTextField } from '../../../kit/inTextField';
import { Tooltip } from '../../../kit/Tooltip';
import { ContextSummary } from '../../../shell/ContextSummary';
import { CopyResult } from '../../../shell/CopyResult';
import { usePageTitle } from '../../../shell/PageTitle';
import { useCopyLink } from '../../../shell/useCopyLink';
import { useShellRoute } from '../../../shell/useShellRoute';
import { contextSearchString } from '../../../state/contextSearch';
import { useExploreFilters } from '../../../state/useExploreFilters';
import { useExploreParams } from '../../../state/useExploreParams';
import { useTimeContext } from '../../../state/useTimeContext';
import { buildShareUrl, parseViewUrl } from '../../../state/viewUrl';
import { autoVis, chooseVis, EXPLORE_VIS, type VisParam } from '../../../vis/autovis';
import { barchartModel } from '../../../vis/barchart';
import { distinctPlan } from '../../../vis/distinctColours';
import { canIsolate } from '../../../vis/framePlan';
import { piePlan } from '../../../vis/pie';
import { useExploreAlertModel } from '../../board/AlertLayer';
import { dialogLoader, LazyDialog } from '../../board/lazyDialog';
import type { AddedTo, AddToBoardDialogProps } from '../../boards/AddToBoardDialog';
import type { TraysControl } from '../browse/traysContext';
import { useFlat } from '../ExploreAlerts';
import { ExploreFilters } from '../ExploreFilters';
import { FieldActions } from '../logs/FieldActions';
import { QueryStatus, statusView } from '../QueryStatus';
import { ResultCard } from '../ResultCard';
import { MetricTiles } from './MetricTiles';
import { fitWords, PromLists, type PromFit } from './PromLists';
import styles from './PromPage.module.css';
import { QueryLine } from './QueryLine';
import { SaveMenu } from './SaveMenu';

/** Adding to a board (SRF-082) is a chunk of its own, with the tree of the boards. */
const addLoader = dialogLoader<AddToBoardDialogProps>(async () => {
  const m = await import('../../boards/AddToBoardDialog');
  return m.AddToBoardDialog;
});

const NO_DIAGNOSTICS: readonly Diagnostic[] = Object.freeze([]);
/** The series table begins with the highest now. */
const HIGHEST_NOW: SortState = { column: 'last', direction: 'descending' };
const NO_FIT: PromFit = {
  metrics: [],
  n: 0,
  total: 0,
  isKnown: false,
  empties: null,
  narrowed: false,
};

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
  const { window: win, dispatch, anchorMs, refreshEpoch, search, timeZone } = time;
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { params, set } = useExploreParams();
  // The board's label filters, which the server applies to every selector (#193, T25-010).
  const exploreFilters = useExploreFilters();
  const { q } = params;
  const rate = params.rate !== 'off';

  const editorRef = useRef<PromQLEditorHandle>(null);
  const runButtonRef = useRef<HTMLButtonElement>(null);
  const trays = useRef<TraysControl | null>(null);
  const control = useCallback((c: TraysControl) => {
    trays.current = c;
  }, []);
  // `rate=off` is about a bare metric; in the address of another query it would say nothing. Undo brings it back.
  const setQuery = useCallback<SetQuery>(
    ({ q: to, beside }, o) => {
      const isBare = reading(to).root?.kind === 'selector';
      const own =
        beside === undefined ? null : ({ rate: beside === 'off' ? 'off' : 'auto' } as const);
      set({ q: to, ...(own ?? (isBare ? {} : { rate: 'auto' })) }, o);
    },
    [set],
  );
  const query = useTextQuery(q, setQuery, editorRef, tenant, params.rate);
  const { draft, now } = query;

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
      filters,
      facts: new FactStore(),
      previews,
    }),
    [api, queryClient, tenant, range, filters, previews],
  );
  const press = usePress(scope, query, rate);

  // --- the run ---

  const modules = useEditorModules();
  const [chartRef, widthPx] = useElementWidth<HTMLDivElement>();
  // A query without a metric runs only when somebody asks for it.
  const [asked, setAsked] = useState<string | null>(null);
  const by = useMemo(() => runsBy(q), [q]);
  const runs = q.trim() !== '' && (by === 'itself' || (by === 'asked' && asked === q));
  const ran = runs ? q : '';
  const bars = params.vis === 'bars' && perStep(ran, 'promql');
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
  const runReady = runs ? editorReady && runnable(inputs) : loaded;
  const run = useExploreRun({
    tenant,
    q: ran,
    inputs,
    widthPx,
    window: win,
    toNow: search.to === 'now',
    range,
    anchorMs,
    epoch: refreshEpoch,
    filters,
    vis: params.vis,
    rankBy: params.rank,
  });

  const dirty = useDraft(draft, (d) => d !== q);
  const draftOver = useDraft(draft, (d) => d !== q && overQueryLimit(d));
  const draftBy = useDraft(draft, runsBy);
  const closing = useDraft(draft, (d) =>
    d === q && run.error === null ? '' : (reading(d).closing ?? ''),
  );
  const [runRefusal, setRunRefusal] = useState<Refusal | 'blank' | null>(null);
  const [sort, setSort] = useState<SortState>(HIGHEST_NOW);
  const [isolatedKey, setIsolatedKey] = useState<string | null>(null);
  const { stop } = press;
  const onDraft = useCallback(
    (text: string) => {
      // The address of a run comes to the field a moment later. Another press may have gone on by then.
      if (text === q && now() !== q) return;
      draft.set(text);
      setRunRefusal(null);
    },
    [draft, now, q],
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
    if (kind === 'asked') setAsked(d);
    if (d !== q) runText(d);
    else if (kind !== 'asked' || asked === d) run.rerun();
  }, [draft, runText, runReady, q, run, stop, asked]);

  const editor = modules.editor;
  const source = useMemo(() => {
    if (editor === null) return null;
    const window = () => winRef.current;
    // eslint-disable-next-line react-hooks/refs -- `window` runs on lookups, not during render
    return editor.createPromSource({ api, queryClient, tenant, window });
  }, [editor, api, queryClient, tenant]);
  const onEscape = useCallback(() => {
    if (runButtonRef.current !== null) runButtonRef.current.focus();
    else trays.current?.into(null);
  }, []);
  // The Inspector closes when Explore runs another query (T25-012); ✎ focuses the editor (T25-015).
  const originKey = useCallback(() => q, [q]);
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
    set({ rate: 'off' }, { replace: true });
  }, [set]);
  const onRank = useCallback(
    (rank: RankBy) => {
      set({ rank }, { replace: true });
    },
    [set],
  );
  const onSort = useCallback((column: SortColumn) => {
    setSort((s) => nextSort(s, column));
  }, []);

  // --- the result ---

  const shown = run.shown;
  const auto = useMemo(
    () =>
      shown === null
        ? null
        : autoVis({
            histogram: shown.planned.histogram,
            rateApplied: shown.planned.rateApplied,
            result: shown.result,
            // Row 11 can fire here: Explore stores nothing (#173 Part 3b §4.4); a partition is a
            // whole, so up to 6 parts are a pie (#175).
            available: EXPLORE_VIS,
            partition: shown.planned.partition === true,
          }),
    [shown],
  );
  // Null only for a string result: autoVis gives a null vis only then.
  const vis = auto === null ? null : chooseVis(params.vis, auto);
  // The unit of the numbers: of the metric, by the source or its name.
  const metrics = useMetricsNow(scope);
  const units = useMemo(
    () =>
      drawnUnits(
        reading(shown?.text ?? ''),
        (name) => metrics.listed(name)?.unit ?? '',
        vis ?? 'line',
        shown?.planned.rateApplied === true,
      ),
    [metrics, shown, vis],
  );
  const plan = useMemo(() => {
    if (shown === null) return null;
    if (shown.result.kind === 'string') return STRING_PLAN;
    if (vis === null) return null;
    return distinctPlan(vis, shown.result, {
      isolatedKey,
      title: t('explore.result.title'),
      units,
      perStep: shown.planned.rateApplied || perStep(shown.text, 'promql'),
    });
  }, [shown, vis, isolatedKey, units]);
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
  const timed = flat && kind !== undefined && marksTime(kind);
  const alerts = useExploreAlerts(
    tenantInfo,
    'promql',
    run.current ? (shown?.text ?? null) : null,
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
    const parts = pie?.kind === 'pie' ? pie.model.all : (model?.all ?? []);
    const all = shortNames(seriesRows(shown.result, null, parts), shown.result);
    return problemRows(all, sort, problem);
  }, [shown, sort, problem, pie, model]);
  const isolatable = shown !== null && canIsolate(vis, shown.result);
  const onIsolate = useMemo(
    () =>
      isolatable
        ? (key: string) => {
            setIsolatedKey((k) => toggleIsolation(k, key));
          }
        : null,
    [isolatable],
  );
  const last = rows.find((r) => r.last !== null)?.last ?? null;
  const drawn = useMemo(
    () => (shown === null ? null : { text: shown.text, rateApplied: shown.planned.rateApplied }),
    [shown],
  );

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
  const { text: live, announce } = usePoliteAnnouncer();
  const { notice } = press;
  const seenFit = useRef('');
  useEffect(() => {
    const words = fit.total === 0 || !fit.isKnown ? '' : fitWords(fit);
    // The first list isn't news.
    if (seenFit.current !== '' && seenFit.current !== words && words !== '') announce(words);
    seenFit.current = words;
  }, [fit, announce]);

  const mayAlert = useCan('alert.rule.write');
  // Create alert (#528 §3.5, T09): the query, the rate chip and the label filters go in
  // navigation state, never in the URL; the search sent keeps only the time context. From the
  // Inspector (#527 §4.1) the inspected series, its entity and a threshold over its values too.
  const createAlert = useCallback(
    (seed: AlertSeed | null) => {
      const prefill: ExplorePrefill = {
        lang: 'promql',
        query: q,
        rate: rate ? 'on' : 'off',
        filters: filters.map((f) => ({ label: f.key, value: f.value })),
      };
      void navigate(`/t/${tenant}/alerts/rules/new${contextSearchString(search)}`, {
        state: { prefill: seed === null ? prefill : prefillWithSeed(prefill, seed) },
      });
    },
    [navigate, tenant, search, q, rate, filters],
  );
  const result = shown?.result;
  const onInspectorAlert = useCallback(
    (req: InspectRequest): string | null => {
      createAlert(
        seedFromInspect(
          req,
          (_ref, key) => seriesValuesOf(result, key),
          () => 'A',
        ),
      );
      return null;
    },
    [createAlert, result],
  );
  // The Inspector's Only and Not on a label of a line (T25 §4.3): a filter in the text, as from the Values list.
  const { press: pressNow } = press;
  const lineActions = useMemo<LineActions>(
    () => ({
      Buttons: FieldActions,
      ofSeries: true,
      fieldAt: () => null,
      filter: ({ name: label }, value, not) => {
        pressNow((r) => {
          const asked = filtersOf(r.selectors).get(label);
          const edit = { do: 'value', label, value, not, on: true } as const;
          const isAlone =
            asked === undefined ||
            not ||
            (asked.is.join('\n') === value && asked.other.length === 0);
          // Only this one: whatever else was asked of the label goes.
          return isAlone ? [edit] : [{ do: 'clearLabel', label }, edit];
        }, q);
      },
    }),
    [pressNow, q],
  );

  // Add to a board (SRF-082): what the page shows now, as a panel.
  const mayBoard = useCan('board.write');
  const [adding, setAdding] = useState<NewPanel | null>(null);
  const [added, setAdded] = useState<(AddedTo & { readonly q: string }) | null>(null);
  const addedLink = useRef<HTMLAnchorElement>(null);
  /** For which query the filters don't fit in. */
  const [cannotAdd, setCannotAdd] = useState<string | null>(null);
  const onBoard = () => {
    // Also while a refresh is out; not of the time before the rate was switched.
    const isAnswer =
      shown !== null &&
      shown.text === q &&
      !(shown.planned.rateCandidate && shown.planned.rateApplied !== rate);
    const panel = panelOf({
      text: q,
      filters,
      rate,
      vis: params.vis,
      rank: params.rank,
      sort,
      drawn: isAnswer ? { ...shown, vis, units } : null,
    });
    setAdding(panel);
    setCannotAdd(panel === null ? q : null);
  };
  const saveRef = useRef<HTMLButtonElement>(null);
  /** Out of the dialog: its menu is gone, so the focus goes to the link of the board, or back to Save. */
  const leaveDialog = (to: AddedTo | null) => {
    setAdding(null);
    if (to !== null) {
      setAdded({ ...to, q });
      announce(tb('done', { board: to.path }));
    }
    // After the dialog's own try, which is in an animation frame.
    requestAnimationFrame(() => {
      setTimeout(() => {
        (to === null ? saveRef : addedLink).current?.focus();
      }, 0);
    });
  };

  const link = useCopyLink();
  const onLink = () => {
    const at = parseViewUrl(pathname, time.anchorMs, timeZone);
    if (at === null) return;
    link.copy(
      buildShareUrl(
        globalThis.location.origin,
        { route: at.route, context: search },
        { keepRelative: false, anchorMs: time.anchorMs, timeZone, rest: time.rest },
      ),
    );
  };

  // --- the search over all lists, and the keys ---

  const [all, setAll] = useState('');
  const allRef = useRef<HTMLInputElement>(null);
  /** Clear begins anew: the lists forget what was in hand. */
  const [cleared, setCleared] = useState(0);
  const onClear = () => {
    stop();
    setAll('');
    setRunRefusal(null);
    setCleared((n) => n + 1);
    runText('');
  };
  // A press that waits is what was done last: Undo takes that back, and Redo has nothing after it.
  const onUndo = useCallback((): boolean => stop() || undo(), [stop, undo]);
  const onRedo = useCallback((): boolean => stop() || redo(), [stop, redo]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.altKey) return;
      const target = e.composedPath()[0] ?? e.target;
      if (inTextField(target)) return;
      if (target instanceof Element && target.closest('[role="dialog"]') !== null) return;
      const mod = e.metaKey || e.ctrlKey;
      if (e.key === '/' && !mod) allRef.current?.focus();
      else if (mod && e.key.toLowerCase() === 'z') {
        if (!(e.shiftKey ? onRedo() : onUndo())) return;
      } else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [onUndo, onRedo]);

  const empty = q.trim() === '';
  const isEmpty = !dirty && shown?.result.kind === 'series' && shown.result.series.length === 0;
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
          note: dirty ? tq('notRun') : null,
        }
      : null;
  // Waiting for the chart's size takes no time that anybody sees.
  const hasStatus = !['none', 'ok', 'waiting'].includes(view.kind);
  const status = (
    <>
      {hasStatus && <QueryStatus view={view} onNarrow={onNarrow} />}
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
      {press.waits && (
        <p role="status" className={cx(styles['later'])}>
          {tq('waits')}
        </p>
      )}
      {cannotAdd === q && filters.length > 0 && <p role="alert">{tb('no.filters')}</p>}
      {added !== null && added.q === q && (
        <p data-added="">
          {tb('done', { board: added.path })}{' '}
          <Link
            ref={addedLink}
            className={cx(styles['undoWord'])}
            // The time of the page, not the board's own: the panel shows what the page did.
            to={{
              pathname: `/t/${tenant}/board/${added.uid}`,
              search: contextSearchString(search),
            }}
          >
            {tb('open', { board: added.title })}
          </Link>
        </p>
      )}
      {link.status !== 'idle' && <CopyResult {...link} />}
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
        {...(mayAlert ? { onCreateAlert: onInspectorAlert } : {})}
      >
        <div className={cx(styles['page'])} data-prom-page="">
          <div className={cx(styles['srOnly'])}>
            <ContextSummary />
          </div>
          <div className={cx(styles['top'])}>
            <div className={cx(styles['all'])}>
              <Icon name="compass" />
              <input
                ref={allRef}
                type="text"
                aria-label={tq('all')}
                placeholder={tq('all')}
                value={all}
                autoComplete="off"
                spellCheck={false}
                data-prom-search=""
                onChange={(e) => {
                  setAll(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === 'ArrowDown' || e.key === 'Enter') trays.current?.into(null);
                  else if (e.key === 'Escape' && all !== '') setAll('');
                  else return;
                  e.preventDefault();
                  e.stopPropagation();
                }}
              />
              <kbd aria-hidden="true">/</kbd>
            </div>
            <Tooltip label={tq('undo')} placement="bottom end">
              <Button
                variant="ghost"
                className={cx(styles['undo'])}
                aria-label={tq('undo')}
                isDisabled={!query.canUndo && !dirty && !press.waits}
                onPress={() => {
                  onUndo();
                }}
              >
                <span className={cx(styles['undoIcon'])} aria-hidden="true" />
              </Button>
            </Tooltip>
            <Button className={cx(styles['clear'])} isDisabled={empty && !dirty} onPress={onClear}>
              {tq('clear')}
            </Button>
            <SaveMenu
              buttonRef={saveRef}
              isEnabled={!empty}
              onAlert={
                mayAlert
                  ? () => {
                      createAlert(null);
                    }
                  : null
              }
              onBoard={mayBoard ? onBoard : null}
              runs={runs && (reading(q).root !== null || (reading(q).deep && shown?.text === q))}
              onLink={onLink}
            />
          </div>
          <ExploreFilters state={exploreFilters} />
          <PromLists
            key={`${tenant} ${cleared}`}
            scope={scope}
            query={query}
            press={press}
            all={all}
            onAll={setAll}
            rate={rate}
            drawn={drawn}
            onServerRate={onServerRate}
            last={last}
            onEdit={onEditQuery}
            control={control}
            onFit={setFit}
          />
          <QueryLine
            modules={modules}
            q={q}
            source={source}
            diagnostics={diagnostics}
            onDraft={onDraft}
            onRun={onRun}
            onEscape={onEscape}
            run={canRun}
            runReady={runReady}
            status={status}
            editorRef={editorRef}
            runButtonRef={runButtonRef}
          />
          {runs ? (
            // Keyed by tenant (T25 §8): a tenant change on this route gets a new chart, canvas and
            // engine frame, so no mark or selection of the last tenant is ever drawn in this one.
            <ResultCard
              key={tenant}
              q={q}
              params={params}
              run={run}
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
              status={view.kind === 'ok' ? view.text : null}
            />
          ) : (
            <MetricTiles
              metrics={fit.metrics}
              fit={fit.narrowed ? fit.n : null}
              previews={previews}
              onChoose={(m) => {
                press.press([{ do: 'metric', name: m.name }]);
                setAll('');
              }}
            />
          )}
          <p aria-live="polite" className={cx(styles['srOnly'])}>
            {live}
          </p>
          {adding !== null && (
            <LazyDialog
              loader={addLoader}
              title={tb('title')}
              failed={t('lazy.failed')}
              onClose={() => {
                leaveDialog(null);
              }}
              props={{
                tenant,
                panel: adding,
                onClose: () => {
                  leaveDialog(null);
                },
                onAdded: leaveDialog,
              }}
            />
          )}
        </div>
      </InspectorHost>
    </LineActionsContext.Provider>
  );
}

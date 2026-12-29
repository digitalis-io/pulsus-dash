/**
 * Explore › Metrics (plan #63 Part C §3.3, §4.1; SRF-027, SRF-030, SRF-031, VIZ-065, IA-020,
 * IA-022): the Query card (picker, Run, the PromQL editor from the lazy chunk, the status line) and
 * the Result card (vis, rate chip, notices, chart, series table). The page owns the draft, the Run
 * order and refusals (T09-015, B.8 #12), the sort and the isolated series (D-ISO); the run itself
 * is `useExploreRun`. The language is reached only through `LANGUAGES` (ADR-0018). Auto-vis offers
 * `EXPLORE_VIS`, so row 11 can choose the bar chart, which the page plans as a `barchartModel`
 * (plan #173 Part 3b §4.4). The rules covering the shown query (#647, ALR-040) are read for the
 * displayed result's query only while it is the URL's and drawn as a board panel's: the badge and
 * list, the chart's alert layer and underlay, and ⚠ before each problem series' row.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCan } from '../../app/can';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import type { RankBy } from '../../boards/rank';
import { useApi } from '../../app/providers';
import { useSessionTenant } from '../../alerts/boardAlerts';
import { useExploreAlerts } from '../../alerts/exploreAlerts';
import type { PromMetadata } from '../../data/decode';
import { perStep } from '../../data/perStep';
import { chartGrid } from '../../data/step';
import type { PromQLEditorHandle } from '../../editor/PromQLEditor';
import type { Diagnostic } from '../../editor/lang/types';
import { marksTime } from '../../engine/canvas2d/layout';
import { promMetadataQuery } from '../../explore/promMetadata';
import { overQueryLimit } from '../../explore/querySize';
import {
  nextSort,
  seriesRows,
  problemRows,
  toggleIsolation,
  type SortColumn,
  type SortState,
} from '../../explore/seriesRows';
import { useEditorModules } from '../../explore/useEditorModules';
import { useElementWidth } from '../../explore/useElementWidth';
import {
  runnable,
  STRING_PLAN,
  useExploreRun,
  type Refusal,
  type RunInputs,
} from '../../explore/useExploreRun';
import { t } from '../../i18n/t';
import { InspectorHost } from '../../inspector/host';
import type { InspectRequest } from '../../inspector/types';
import type { ExplorePrefill } from '../../alerts/draft';
import {
  prefillWithSeed,
  seedFromInspect,
  seriesValuesOf,
  type AlertSeed,
} from '../../alerts/seed';
import { cx } from '../../kit/cx';
import { ContextSummary } from '../../shell/ContextSummary';
import { usePageTitle } from '../../shell/PageTitle';
import { useShellRoute } from '../../shell/useShellRoute';
import { contextSearchString } from '../../state/contextSearch';
import { useExploreFilters } from '../../state/useExploreFilters';
import { useExploreParams } from '../../state/useExploreParams';
import { useTimeContext } from '../../state/useTimeContext';
import { autoVis, chooseVis, EXPLORE_VIS, type VisParam } from '../../vis/autovis';
import { barchartModel } from '../../vis/barchart';
import { piePlan } from '../../vis/pie';
import { distinctPlan } from '../../vis/distinctColours';
import { canIsolate } from '../../vis/framePlan';
import { panelUnits } from '../../vis/units';
import styles from '../pages.module.css';
import { ExploreFilters } from './ExploreFilters';
import { QueryCard } from './QueryCard';
import { QueryStatus, statusView } from './QueryStatus';
import { useFlat } from './ExploreAlerts';
import { ResultCard } from './ResultCard';
import { useExploreAlertModel } from '../board/AlertLayer';

const NO_META: PromMetadata['metrics'] = Object.freeze({});
const NO_DIAGNOSTICS: readonly Diagnostic[] = Object.freeze([]);

export function MetricsPage() {
  usePageTitle(t('explore.metrics.title'));
  const api = useApi();
  const queryClient = useQueryClient();
  const { tenant } = useShellRoute();
  const { window: win, dispatch, anchorMs, refreshEpoch, search, timeZone } = useTimeContext();
  const navigate = useNavigate();
  const { params, set } = useExploreParams();
  // The board's label filters, which the server applies to every selector (#193, T25-010).
  const exploreFilters = useExploreFilters();
  const q = params.q;

  const modules = useEditorModules();
  // The picker's and completion's metadata only: the server reads metric types itself (ADR-0021).
  const metaQ = useQuery(promMetadataQuery(api, tenant));
  const meta = metaQ.data?.metrics ?? NO_META;
  const [chartRef, widthPx] = useElementWidth<HTMLDivElement>();
  const bars = params.vis === 'bars' && perStep(q, 'promql');
  const stepMs =
    widthPx === null ? null : (chartGrid(win.fromMs, win.toMs, widthPx, bars)?.stepMs ?? null);
  const rate = params.rate !== 'off';
  // The field is final: the editor, or the fallback text area when the editor failed.
  const editorReady = modules.editor !== null || modules.editorFailed;
  // An import failed (#147): the run is degraded, so it needs no language. Not before the field is
  // final: the URL query does not run while a later editor may still mount (M2).
  const degraded = modules.failed && editorReady;
  const inputs = useMemo<RunInputs>(
    () => ({ lang: modules.lang, degraded, stepMs, rate, bars }),
    [modules.lang, degraded, stepMs, rate, bars],
  );
  const runReady = editorReady && runnable(inputs);
  const run = useExploreRun({
    tenant,
    q,
    inputs,
    widthPx,
    window: win,
    toNow: search.to === 'now',
    range: `${search.from}|${search.to}|${timeZone}`,
    anchorMs,
    epoch: refreshEpoch,
    filters: exploreFilters.filters,
    vis: params.vis,
    rankBy: params.rank,
  });

  // The draft lives in a ref: typing re-renders nothing unless one of the flags below flips.
  const draftRef = useRef(q);
  /** The text run last, until the address has it: what was typed since then is the draft. */
  const ranRef = useRef<string | null>(null);
  const qRef = useRef(q);
  // `differs` of the draft against `q` when it was typed: a new `q` makes the draft clean again.
  const [draft, setDraft] = useState({ q, differs: false });
  const dirty = draft.differs && draft.q === q;
  const [draftOver, setDraftOver] = useState(false);
  const [runRefusal, setRunRefusal] = useState<Refusal | null>(null);
  const [sort, setSort] = useState<SortState | null>(null);
  const [isolatedKey, setIsolatedKey] = useState<string | null>(null);
  const editorRef = useRef<PromQLEditorHandle>(null);
  const runButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    qRef.current = q;
    if (ranRef.current !== q) draftRef.current = q;
    ranRef.current = null;
    const differs = draftRef.current !== q;
    setDraft((d) => (d.q === q && d.differs === differs ? d : { q, differs }));
  }, [q]);

  // The window the completion lookups read, kept current. The source reads it on each lookup,
  // never while rendering, so a new window needs no new source (T09-014: one per tenant).
  const winRef = useRef(win);
  useEffect(() => {
    winRef.current = win;
  }, [win]);
  const editor = modules.editor;
  const source = useMemo(() => {
    if (editor === null) return null;
    const window = () => winRef.current;
    // eslint-disable-next-line react-hooks/refs -- `window` runs on lookups, not during render
    return editor.createPromSource({ api, queryClient, tenant, window });
  }, [editor, api, queryClient, tenant]);

  const onDraft = useCallback((text: string) => {
    draftRef.current = text;
    const at = qRef.current;
    const differs = text !== at;
    setDraft((d) => (d.q === at && d.differs === differs ? d : { q: at, differs }));
    setDraftOver(overQueryLimit(text));
    setRunRefusal(null);
  }, []);

  const onRun = useCallback(() => {
    const d = draftRef.current;
    if (d.trim() === '') {
      setRunRefusal(null);
      set({ q: '' }, { replace: false });
      return;
    }
    if (overQueryLimit(d)) {
      setRunRefusal('queryTooLarge');
      return;
    }
    // Only a key can reach this while not ready (the button is disabled): the status says why.
    if (!runReady) return;
    setRunRefusal(null);
    if (d !== q) {
      ranRef.current = d;
      set({ q: d }, { replace: false });
    } else run.rerun();
  }, [set, runReady, q, run]);

  const onEscape = useCallback(() => {
    runButtonRef.current?.focus();
  }, []);
  // The Inspector closes when Explore runs another query (T25-012); ✎ focuses the editor (T25-015).
  const originKey = useCallback(() => q, [q]);
  const onEditQuery = useCallback(() => {
    editorRef.current?.focus();
  }, []);
  const onPick = useCallback((name: string) => {
    editorRef.current?.insert(name);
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
  const onRate = useCallback(() => {
    set({ rate: params.rate === 'off' ? 'auto' : 'off' }, { replace: true });
  }, [set, params.rate]);
  const onRank = useCallback(
    (rank: RankBy) => {
      set({ rank }, { replace: true });
    },
    [set],
  );
  const onSort = useCallback((column: SortColumn) => {
    setSort((s) => nextSort(s, column));
  }, []);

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
  const plan = useMemo(() => {
    if (shown === null) return null;
    if (shown.result.kind === 'string') return STRING_PLAN;
    if (vis === null) return null;
    return distinctPlan(vis, shown.result, {
      isolatedKey,
      title: t('explore.result.title'),
      units: panelUnits(undefined, vis, shown.planned.rateApplied),
      perStep: shown.planned.rateApplied || perStep(shown.text, 'promql'),
    });
  }, [shown, vis, isolatedKey]);
  // The pie's plan (#175): its guard may draw it as bars, with the notice.
  const pie = useMemo(() => {
    if (vis !== 'pie' || shown === null || shown.result.kind === 'string') return null;
    return piePlan(shown.result, {
      title: t('explore.result.title'),
      unit: panelUnits(undefined, 'pie', shown.planned.rateApplied).value,
      options: undefined,
      thresholds: null,
      legendFormat: null,
    });
  }, [vis, shown]);
  // The bar chart's model (#173 Part 3b §4.4): Explore has no options, thresholds or baseline.
  const model = useMemo(() => {
    if (pie?.kind === 'bars') return pie.model;
    if (vis !== 'barchart' || shown === null || shown.result.kind === 'string') return null;
    return barchartModel(shown.result, {
      title: t('explore.result.title'),
      unit: panelUnits(undefined, 'barchart', shown.planned.rateApplied).value,
      options: undefined,
      thresholds: null,
    });
  }, [vis, shown, pie]);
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
    q,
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
    return problemRows(seriesRows(shown.result, null, parts), sort, problem);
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
    runRefusal,
    draftOver,
    runReady,
    editorLoaded: editorReady,
    run,
    diagnostics,
  });

  const mayAlert = useCan('alert.rule.write');
  // Create alert (#528 §3.5, T09): the query, the rate chip and the label filters go in
  // navigation state, never in the URL; the search sent keeps only the time context. From the
  // Inspector (#527 §4.1) the inspected series, its entity and a threshold over its values too.
  const createAlert = useCallback(
    (seed: AlertSeed | null) => {
      const prefill: ExplorePrefill = {
        lang: 'promql',
        query: q,
        rate: params.rate === 'off' ? 'off' : 'on',
        filters: exploreFilters.filters.map((f) => ({ label: f.key, value: f.value })),
      };
      void navigate(`/t/${tenant}/alerts/rules/new${contextSearchString(search)}`, {
        state: { prefill: seed === null ? prefill : prefillWithSeed(prefill, seed) },
      });
    },
    [navigate, tenant, search, q, params.rate, exploreFilters.filters],
  );
  const onCreateAlert = useCallback(() => {
    createAlert(null);
  }, [createAlert]);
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

  return (
    <InspectorHost
      surface="explore"
      filters={exploreFilters.filters}
      originKey={originKey}
      onEditQuery={onEditQuery}
      {...(mayAlert ? { onCreateAlert: onInspectorAlert } : {})}
    >
      <div className={cx(styles['page'])}>
        <ContextSummary />
        <ExploreFilters state={exploreFilters} />
        <QueryCard
          modules={modules}
          tenant={tenant}
          q={q}
          source={source}
          meta={meta}
          diagnostics={diagnostics}
          onDraft={onDraft}
          onRun={onRun}
          onEscape={onEscape}
          onPick={onPick}
          status={<QueryStatus view={view} onNarrow={onNarrow} />}
          runReady={runReady}
          onCreateAlert={mayAlert ? onCreateAlert : null}
          editorRef={editorRef}
          runButtonRef={runButtonRef}
        />
        {/* Keyed by tenant (T25 §8): a tenant change on this route gets a new chart, canvas and
            engine frame, so no mark or selection of the last tenant is ever drawn in this one. */}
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
          alerts={alerts}
          alertModel={alertModel}
          onView3d={onView3d}
          sort={sort}
          onSort={onSort}
          isolatedKey={isolatedKey}
          onIsolate={onIsolate}
          onVis={onVis}
          onRate={onRate}
          onRank={onRank}
          onNarrow={onNarrow}
          chartRef={chartRef}
        />
      </div>
    </InspectorHost>
  );
}

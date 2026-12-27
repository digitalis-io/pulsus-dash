/**
 * Explore › Logs (plan #66 Part C §3.9, §4; SRF-033, SRF-036, PRF-030, PRF-031, IA-022): the
 * Query card (the LogQL editor from the lazy chunk, Run, the status line), then one results column
 * whose width is the run's: the Volume and Log lines cards for a stream answer, or the Result card
 * for a metric answer. One Run makes two requests from the URL text, the Context window and the
 * width held per step: the pager (`useLogPager`) and the volume query (`useLogsVolume`). A new
 * window, text, direction or tenant is a new key (the old requests abort); a Run with unchanged
 * text, drift's Run again and the shell's refresh under a fixed window are a new pager generation.
 * The language is reached only through `LANGUAGES` (ADR-0018 §5); nothing is planned here
 * (ADR-0021 §2). A metric answer's chart shows the rules covering its query (#647, ALR-040) while
 * the kept answer is the URL query's.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useCan } from '../../app/can';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useApi } from '../../app/providers';
import { useSessionTenant } from '../../alerts/boardAlerts';
import { useExploreAlerts } from '../../alerts/exploreAlerts';
import type { Diagnostic } from '../../editor/lang/types';
import type { QueryEditorHandle } from '../../editor/QueryEditorHost';
import {
  firstPageError,
  layoutOf,
  logsStatusView,
  nextLast,
  pagerInput,
  type LastLogsResult,
} from '../../explore/logsRun';
import { overQueryLimit } from '../../explore/querySize';
import { barSteps } from '../../data/step';
import { useStepWidth } from '../../explore/stepWidth';
import { useElementWidth } from '../../explore/useElementWidth';
import type { Refusal } from '../../explore/useExploreRun';
import { useLogqlModules } from '../../explore/useLogqlModules';
import { useLogsVolume } from '../../explore/useLogsVolume';
import { t } from '../../i18n/t';
import { InspectorHost } from '../../inspector/host';
import { cx } from '../../kit/cx';
import { EmptyState } from '../../kit/EmptyState';
import type { PatternBaseline } from '../../api/types';
import type { DedupeMode } from '../../logs/dedupe';
import type { LogMode } from '../../logs/patternMode';
import { useKeptEmpty } from '../../logs/useKeptEmpty';
import { useLogPager, useLogPagerState } from '../../logs/useLogPager';
import { ContextSummary } from '../../shell/ContextSummary';
import { usePageTitle } from '../../shell/PageTitle';
import { useShellRoute } from '../../shell/useShellRoute';
import { contextSearchString } from '../../state/contextSearch';
import { useExploreFilters } from '../../state/useExploreFilters';
import { useLogsParams } from '../../state/useLogsParams';
import { useTimeContext } from '../../state/useTimeContext';
import pageStyles from '../pages.module.css';
import styles from './Explore.module.css';
import { LogsMetricCard } from './LogsMetricCard';
import { useFlat } from './ExploreAlerts';
import { ExploreFilters } from './ExploreFilters';
import { LogsQueryCard } from './LogsQueryCard';
import { LogsStreamCard } from './LogsStreamCard';
import { LogsVolumeCard } from './LogsVolumeCard';
import { QueryStatus } from './QueryStatus';

const NO_DIAGNOSTICS: readonly Diagnostic[] = Object.freeze([]);

export function LogsPage() {
  usePageTitle(t('explore.logs.title'));
  const api = useApi();
  const queryClient = useQueryClient();
  const { tenant } = useShellRoute();
  const { window: win, dispatch, refreshEpoch, search, timeZone } = useTimeContext();
  const navigate = useNavigate();
  const { params, set } = useLogsParams();
  // The board's label filters, which the server applies to every selector (#193, T25-010).
  const exploreFilters = useExploreFilters();
  const { q, dir, wrap, minimap, prettify, dedupe, mode, patternBaseline } = params;

  const modules = useLogqlModules();
  const [resultsRef, widthPx] = useElementWidth<HTMLDivElement>();
  const step = useStepWidth(win, widthPx);
  // The volume's bars: at most a step per 4 px of their plot (#849).
  const volumeStep = useStepWidth(win, widthPx === null ? null : barSteps(widthPx));
  // Nothing runs before the field is final (the editor, or the fallback text area when it failed)
  // and the language has loaded or an import failed (LP20–LP22, #147), as on Explore › Metrics.
  const editorReady = modules.editor !== null || modules.editorFailed;
  const loaded = editorReady && (modules.lang !== null || modules.failed);
  const runStep = loaded ? step : null;
  const runReady = runStep !== null;
  const urlRefusal = useMemo(() => (overQueryLimit(q) ? ('queryTooLarge' as const) : null), [q]);

  const [runSeq, setRunSeq] = useState(0);
  const input = useMemo(
    () =>
      pagerInput({ tenant, q, window: win, step: runStep, dir, filters: exploreFilters.filters }),
    [tenant, q, win, runStep, dir, exploreFilters.filters],
  );
  const pager = useLogPager(input, api, `${String(refreshEpoch)}.${String(runSeq)}`);
  const state = useLogPagerState(pager);
  // The range as written: a refresh keeps it (`data/answered.ts`).
  const range = `${search.from}|${search.to}|${timeZone}`;
  const kept = useKeptEmpty(
    pager,
    state,
    input === null ? null : JSON.stringify([tenant, q, exploreFilters.key, range]),
  );
  const volume = useLogsVolume({
    tenant,
    q,
    window: win,
    step: loaded ? volumeStep : null,
    enabled: q.trim() !== '' && urlRefusal === null && runStep !== null,
    filters: exploreFilters.filters,
    range,
  });

  // The last first-page answer of this tenant (§4.2), kept while rendering: a tenant switch never
  // shows the old tenant's layout or series, even for one frame.
  const [last, setLast] = useState<LastLogsResult | null>(null);
  const cur = nextLast(last, tenant, state, exploreFilters.key);
  if (cur !== last) setLast(cur);
  const layout = layoutOf(state?.phase ?? null, cur?.layout ?? null);
  // The rules covering the metric answer's query (#647 §4.1): read only while it is the current
  // pager's settled answer (its text, window and run; not a kept one) and the chart is in 2D.
  const tenantInfo = useSessionTenant(tenant);
  const [flat, onView3d] = useFlat();
  const metric = state?.phase === 'series' && state.series === cur?.series ? cur.series : null;
  const alerts = useExploreAlerts(
    tenantInfo,
    'logql',
    metric === null ? null : q,
    q,
    flat && metric !== null,
  );

  // The draft lives in a ref: typing re-renders nothing unless one of the flags below flips.
  const draftRef = useRef(q);
  const qRef = useRef(q);
  // `differs` of the draft against `q` when it was typed: a new `q` makes the draft clean again.
  const [draft, setDraft] = useState({ q, differs: false });
  const dirty = draft.differs && draft.q === q;
  const [draftOver, setDraftOver] = useState(false);
  const [runRefusal, setRunRefusal] = useState<Refusal | null>(null);
  const editorRef = useRef<QueryEditorHandle>(null);
  const runButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    qRef.current = q;
    draftRef.current = q;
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
    return editor.createLogSource({ api, queryClient, tenant, window });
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
      set({ q: d }, { replace: false });
      return;
    }
    setRunSeq((n) => n + 1);
    volume.rerun();
  }, [set, runReady, q, volume]);

  const onEscape = useCallback(() => {
    runButtonRef.current?.focus();
  }, []);
  // The Inspector closes when Explore runs another query (T25-012); ✎ focuses the editor (T25-015).
  const originKey = useCallback(() => q, [q]);
  const onEditQuery = useCallback(() => {
    editorRef.current?.focus();
  }, []);
  const onNarrow = useCallback(() => {
    dispatch({ type: 'zoom', dir: 'in' });
  }, [dispatch]);
  // Drift's Run again: a new pager for the same run; the volume is unchanged.
  const onRerun = useCallback(() => {
    setRunSeq((n) => n + 1);
  }, []);
  const onDirectionChange = useCallback(
    (d: 'backward' | 'forward') => {
      set({ dir: d }, { replace: true });
    },
    [set],
  );
  const onWrapChange = useCallback(
    (w: boolean) => {
      set({ wrap: w }, { replace: true });
    },
    [set],
  );
  const onMinimapChange = useCallback(
    (on: boolean) => {
      set({ minimap: on }, { replace: true });
    },
    [set],
  );
  const onPrettifyChange = useCallback(
    (on: boolean) => {
      set({ prettify: on }, { replace: true });
    },
    [set],
  );
  const onDedupeChange = useCallback(
    (m: DedupeMode) => {
      set({ dedupe: m }, { replace: true });
    },
    [set],
  );
  const onModeChange = useCallback(
    (m: LogMode) => {
      set({ mode: m }, { replace: true });
    },
    [set],
  );
  const onPatternBaselineChange = useCallback(
    (b: PatternBaseline) => {
      set({ patternBaseline: b }, { replace: true });
    },
    [set],
  );

  const lang = modules.lang;
  const runError = firstPageError(state);
  // The server maps PulsusDB's position to the raw text (ADR-0021 §3): the mapping is the identity.
  const diagnostics = useMemo(
    () =>
      !dirty && runError !== null && lang !== null
        ? lang.diagnosticsOf(q, runError, (i) => i, q)
        : NO_DIAGNOSTICS,
    [dirty, runError, lang, q],
  );
  const view = logsStatusView({
    runRefusal,
    draftOver,
    urlRefusal,
    runReady,
    editorLoaded: editorReady,
    state,
    dir,
    diagnostics,
  });

  const mayAlert = useCan('alert.rule.write');
  // Create alert (#528 §3.5, T09): the query and the label filters go in navigation state.
  const onCreateAlert = useCallback(() => {
    void navigate(`/t/${tenant}/alerts/rules/new${contextSearchString(search)}`, {
      state: {
        prefill: {
          lang: 'logql',
          query: q,
          filters: exploreFilters.filters.map((f) => ({ label: f.key, value: f.value })),
        },
      },
    });
  }, [navigate, tenant, search, q, exploreFilters.filters]);
  // The Inspector's Create alert (#527 §4.1): a log line or a volume bar has no series to seed.
  const onInspectorAlert = useCallback((): string | null => {
    onCreateAlert();
    return null;
  }, [onCreateAlert]);

  return (
    <InspectorHost
      surface="explore"
      filters={exploreFilters.filters}
      originKey={originKey}
      onEditQuery={onEditQuery}
      {...(mayAlert ? { onCreateAlert: onInspectorAlert } : {})}
    >
      <div className={cx(pageStyles['page'])}>
        <ContextSummary />
        <ExploreFilters state={exploreFilters} />
        <LogsQueryCard
          modules={modules}
          q={q}
          source={source}
          diagnostics={diagnostics}
          onDraft={onDraft}
          onRun={onRun}
          onEscape={onEscape}
          status={<QueryStatus view={view} onNarrow={onNarrow} />}
          runReady={runReady}
          onCreateAlert={mayAlert ? onCreateAlert : null}
          editorRef={editorRef}
          runButtonRef={runButtonRef}
        />
        {/* Keyed by tenant (T25 §8): a tenant change on this route gets new charts, canvases,
            engine frames and log list, so nothing of the last tenant is ever drawn in this one. */}
        <div key={tenant} ref={resultsRef} className={cx(styles['results'])} data-logs-results="">
          {q === '' ? (
            <EmptyState title={t('explore.logs.empty')}>
              <p className={cx(pageStyles['muted'])}>{t('explore.logs.emptyDetail')}</p>
            </EmptyState>
          ) : layout === 'series' ? (
            <LogsMetricCard
              q={q}
              series={cur?.series ?? null}
              alerts={alerts}
              onView3d={onView3d}
              fetching={state === null || state.phase === 'pending'}
              settled={kept.state?.phase === 'series'}
              onNarrow={onNarrow}
            />
          ) : (
            <>
              <LogsVolumeCard
                q={q}
                volume={volume}
                showError={state?.phase === 'streams'}
                onNarrow={onNarrow}
              />
              <LogsStreamCard
                q={q}
                pager={kept.pager}
                state={kept.state}
                wrap={wrap}
                onWrapChange={onWrapChange}
                minimap={minimap}
                onMinimapChange={onMinimapChange}
                prettify={prettify}
                onPrettifyChange={onPrettifyChange}
                dedupe={dedupe}
                onDedupeChange={onDedupeChange}
                mode={mode}
                onModeChange={onModeChange}
                patternBaseline={patternBaseline}
                onPatternBaselineChange={onPatternBaselineChange}
                patternsApi={api}
                onDirectionChange={onDirectionChange}
                onRerun={onRerun}
                onNarrow={onNarrow}
              />
            </>
          )}
        </div>
      </div>
    </InspectorHost>
  );
}

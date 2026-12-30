/**
 * The pure parts of an Explore › Logs run (plan #66 Part C §3.8, §4.2, §4.3): the pager input,
 * the layout and what it keeps, the volume and metric frame plans, and the status line.
 */
import type { LabelFilter } from '../api/types';
import type { LogsResult, VolumeResult } from '../data/decode';
import { atStepStart, type FrameData } from '../data/frames';
import type { Diagnostic } from '../editor/lang/types';
import type { VisSpec } from '../engine/api';
import { formatValue } from '../i18n/format';
import { t } from '../i18n/t';
import type { LogPagerInput, LogPagerState } from '../logs/logPager';
import type { StatusView } from '../pages/explore/QueryStatus';
import type { ExploreResult } from '../vis/autovis';
import { distinctPlan } from '../vis/distinctColours';
import type { FramePlan } from '../vis/framePlan';
import { COUNT_STYLE } from '../vis/style';
import { panelUnits } from '../vis/units';
import { overQueryLimit } from './querySize';
import { errorView, refusalText } from './statusText';
import type { StepWidth } from './stepWidth';
import type { Refusal } from './useExploreRun';

/** Volume stack order, bottom to top. */
export const VOLUME_STACK = [
  'critical',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'unknown',
] as const;

/** Null when `q` is blank, over 128 KB, or the step is unknown. */
export function pagerInput(a: {
  readonly tenant: string;
  readonly q: string;
  readonly window: { readonly fromMs: number; readonly toMs: number };
  readonly step: StepWidth | null;
  readonly dir: 'backward' | 'forward';
  /** The label filters (#193); absent = none. */
  readonly filters?: readonly LabelFilter[];
}): LogPagerInput | null {
  const { q, step } = a;
  if (q.trim() === '' || overQueryLimit(q) || step === null) return null;
  return {
    tenant: a.tenant,
    query: q,
    fromMs: a.window.fromMs,
    toMs: a.window.toMs,
    widthPx: step.widthPx,
    direction: a.dir,
    ...(a.filters === undefined || a.filters.length === 0 ? {} : { filters: a.filters }),
  };
}

export type LogsLayout = 'streams' | 'series';
type SeriesResult = Extract<LogsResult, { kind: 'series' }>;

/**
 * The last first-page answer of this tenant and filter set: what the layout and the Result card
 * keep (D-RUN). The series is never kept under another filter set (#193).
 */
export interface LastLogsResult {
  readonly tenant: string;
  /** The filters' JSON the answer ran with; `[]` with none. */
  readonly filters?: string;
  readonly layout: LogsLayout;
  /** The series of the last `series` answer; null after a `streams` answer. */
  readonly series: SeriesResult | null;
}

/**
 * phase `streams` → `{tenant, 'streams', null}`; phase `series` → `{tenant, 'series', state.series}`;
 * null state, `pending`, `failed` → `prev` when `prev.tenant === tenant` and its filters are
 * `filters`; the same tenant under other filters keeps the layout without the series; else null.
 * Returns `prev` itself when the result would be equal (same tenant, filters, layout and series).
 */
export function nextLast(
  prev: LastLogsResult | null,
  tenant: string,
  s: LogPagerState | null,
  filters = '[]',
): LastLogsResult | null {
  const same = prev?.tenant === tenant && (prev.filters ?? '[]') === filters;
  const of = (layout: LogsLayout, series: SeriesResult | null): LastLogsResult =>
    filters === '[]' ? { tenant, layout, series } : { tenant, filters, layout, series };
  if (s?.phase === 'streams') {
    return same && prev.layout === 'streams' && prev.series === null ? prev : of('streams', null);
  }
  if (s?.phase === 'series' && s.series !== null) {
    return same && prev.layout === 'series' && prev.series === s.series
      ? prev
      : of('series', s.series);
  }
  if (same) return prev;
  return prev?.tenant === tenant ? of(prev.layout, null) : null;
}

/** `streams` / `series` phases decide; `pending`, `failed` and no pager keep `last` (default `streams`). */
export function layoutOf(
  phase: LogPagerState['phase'] | null,
  last: LogsLayout | null,
): LogsLayout {
  if (phase === 'streams' || phase === 'series') return phase;
  return last ?? 'streams';
}

/** Bars: title `explore.logs.volume.title`, unit suffix `explore.logs.volume.unit`, stacking normal,
 *  categoryLabel 'level', categoryOrder VOLUME_STACK, counts; data = the
 *  result's series at their steps' starts (`atStepStart`). */
export function volumePlan(v: VolumeResult): { readonly spec: VisSpec; readonly data: FrameData } {
  return {
    spec: {
      kind: 'bars',
      title: t('explore.logs.volume.title'),
      unit: { kind: 'suffix', suffix: t('explore.logs.volume.unit') },
      stacking: 'normal',
      categoryLabel: 'level',
      categoryOrder: VOLUME_STACK,
      counts: true,
      stepMs: v.stepMs,
    },
    data: { kind: 'series', series: atStepStart(v.series, v.stepMs) },
  };
}

/** No line was counted: no level at all, or only zeros (#888). */
export function emptyVolume(v: VolumeResult): boolean {
  return !v.series.some((s) => s.values.some((n) => n > 0));
}

/** A log metric answer as Explore's range result (the alert model's problem series, #647). */
export function metricResult(s: SeriesResult): ExploreResult {
  return {
    kind: 'series',
    source: 'range',
    series: s.series,
    stepMs: s.stepMs,
    completeness: s.completeness,
  };
}

/** A log metric's units: no stored unit, no rate rewrite. */
const NO_UNITS = panelUnits(undefined, 'line', false);

/** `distinctPlan('line', {kind:'series', source:'range', series, stepMs, completeness}, {isolatedKey:
 *  null, title: t('explore.result.title'), units: none})`: a log metric ignores `vis.unit`. A count
 *  of log lines (`countLike`) draws a step with no sample as 0 (`COUNT_STYLE`, T27-002). */
export function metricPlan(s: SeriesResult): FramePlan {
  const plan = distinctPlan('line', metricResult(s), {
    isolatedKey: null,
    title: t('explore.result.title'),
    units: NO_UNITS,
  });
  if (s.countLike !== true || plan.notice !== null || plan.spec.kind !== 'line') return plan;
  return { ...plan, spec: { ...plan.spec, style: COUNT_STYLE } };
}

/** The first page's error: `state.tail.error` when `phase === 'failed'`, else null. */
export function firstPageError(s: LogPagerState | null): unknown {
  return s?.phase === 'failed' ? s.tail.error : null;
}

const COUNT = new Intl.NumberFormat('en-GB');
const NONE: StatusView = { kind: 'none' };

/** The status line (§3.8): the first row that applies. */
export function logsStatusView(i: {
  readonly runRefusal: Refusal | null;
  readonly draftOver: boolean;
  readonly urlRefusal: 'queryTooLarge' | null;
  readonly runReady: boolean;
  readonly editorLoaded: boolean;
  readonly state: LogPagerState | null;
  readonly dir: 'backward' | 'forward';
  readonly diagnostics: readonly Diagnostic[];
}): StatusView {
  if (i.runRefusal !== null) return { kind: 'refused', text: refusalText(i.runRefusal) };
  if (i.draftOver) return { kind: 'limit', text: refusalText('queryTooLarge') };
  if (i.urlRefusal !== null) return { kind: 'refused', text: refusalText(i.urlRefusal) };
  if (i.editorLoaded && !i.runReady) return { kind: 'waiting', text: t('explore.query.waiting') };
  const e = errorView(firstPageError(i.state), i.diagnostics);
  if (e !== null) return { kind: 'error', text: e.text, narrow: e.narrow };
  const s = i.state;
  const order = t(
    i.dir === 'forward' ? 'explore.logs.order.forward' : 'explore.logs.order.backward',
  );
  if (s?.phase === 'streams') {
    return s.atEnd && s.total !== null
      ? { kind: 'ok', text: t('explore.logs.status.all', { count: COUNT.format(s.total), order }) }
      : {
          kind: 'ok',
          text: t('explore.logs.status.streams', { count: COUNT.format(s.endOrd), order }),
        };
  }
  if (s?.phase === 'series' && s.series !== null) {
    const step = formatValue(s.series.stepMs, { kind: 'time', base: 'ms' });
    return {
      kind: 'ok',
      text: t('explore.logs.status.series', { count: s.series.series.length, step }),
    };
  }
  return NONE;
}

/**
 * The Result card of Explore › Metrics (plan #63 Part C §3.3, §4.1, C.2): the vis control, the rate
 * chip and the sent query, the completeness notice, the chart host (always mounted, so its width is
 * known before the first Run) with the shimmer, and the series table. An empty query shows only
 * the empty state. With `vis=barchart` the host holds a `CategoryChart` with its meter and table
 * view (Shift+T); a click inspects and never filters (plan #173 Part 3b §4.4). The rules covering
 * the shown query (#647 §4.2) put their badge in the toolbar after Rank by, and their alert layer
 * (panel `explore`) and underlay on a line chart, as a board panel's.
 */
import { useCallback, useMemo, useState, type JSX, type RefCallback } from 'react';
import { ToggleButton } from 'react-aria-components';
import { CategoryChart } from '../../charts/CategoryChart';
import { PieChart } from '../../charts/PieChart';
import type { PieModel } from '../../vis/pie';
import { ChartFrame } from '../../charts/ChartFrame';
import { BarsNote, BarsNoteContext, useBarsNote } from '../../charts/barsNote';
import { View3dSlotContext, useView3dSlot } from '../../charts/view3dSlot';
import { StateTimelineChart } from '../../charts/StateTimelineChart';
import { SeriesTable } from '../../charts/SeriesTable';
import { useHoveredValues } from '../../charts/readout';
import type { CategoryRow, FrameData, PickEvent, View3dState } from '../../engine/api';
import type { ExploreAlerts } from '../../alerts/exploreAlerts';
import type { PanelAlertModel } from '../../alerts/overlays';
import { ExploreAlertsTool, useChartAlerts } from './ExploreAlerts';
import { drawnColours } from '../../engine/canvas2d/statGround';
import { useComparisonLayers } from '../../vis/useComparisonLayers';
import {
  TABLE_ROWS,
  type SeriesRow,
  type SortColumn,
  type SortState,
} from '../../explore/seriesRows';
import { useDelayedFlag } from '../../explore/useDelayedFlag';
import type { ExploreRun } from '../../explore/useExploreRun';
import { t } from '../../i18n/t';
import type { InspectOrigin } from '../../inspector/types';
import { useChartInspect } from '../../inspector/useChartInspect';
import { Card } from '../../kit/Card';
import { cx } from '../../kit/cx';
import { EmptyState } from '../../kit/EmptyState';
import { Icon } from '../../kit/Icon';
import { SegmentedControl, type SegmentedOption } from '../../kit/SegmentedControl';
import type { BoardFilter } from '../../state/boardParams';
import type { ExploreParams } from '../../state/exploreParams';
import { useFollowing } from '../../state/followWindow';
import { useTimeContext } from '../../state/useTimeContext';
import type { AutoVis, VisKind, VisParam } from '../../vis/autovis';
import { barAction, type BarContext } from '../../vis/barAction';
import type { BarchartModel } from '../../vis/barchart';
import type { FramePlan } from '../../vis/framePlan';
import { noDataOf } from '../../vis/noData';
import { panelUnits } from '../../vis/units';
import type { RankBy, RankEntry } from '../../boards/rank';
import { PanelRankNote } from '../board/PanelRankNote';
import { RankByField } from '../board/RankByField';
import { View3dTool } from '../../panels/View3DButton';
import pageStyles from '../pages.module.css';
import { CompletenessNotice } from './CompletenessNotice';
import styles from './Explore.module.css';
import { NothingToDraw } from './NothingToDraw';

/** Explore applies no board filters (T25-010). */
const NO_FILTERS: readonly BoardFilter[] = Object.freeze([]);

/** Explore's table columns (plan #64 Part B §3.6). */
const TABLE_COLUMNS = ['last', 'max'] as const;

export interface ResultCardProps {
  readonly q: string;
  readonly params: ExploreParams;
  readonly run: ExploreRun;
  readonly auto: AutoVis | null;
  /** The vis drawn; null only for a string result. */
  readonly vis: VisKind | null;
  readonly plan: FramePlan | null;
  /** The bar chart's model with `vis` barchart (or a pie drawn as bars) and a series or scalar result; else null. */
  readonly model: BarchartModel | null;
  /** The pie's model with `vis` pie that its guard drew as a pie (#175); else null. */
  readonly pie?: PieModel | null;
  /** The guard's notice when a pie is drawn as bars (T22-009); else null. */
  readonly notice?: string | null;
  readonly rows: readonly SeriesRow[];
  /** The rules covering the shown query (#647); absent: none. */
  readonly alerts?: ExploreAlerts;
  /** Their chart model on a line chart; null without rules or for another kind. */
  readonly alertModel?: PanelAlertModel | null;
  /** The chart's 2D/3D view (#647: alerts are read and drawn in 2D only). */
  readonly onView3d?: (s: View3dState) => void;
  readonly sort: SortState | null;
  readonly onSort: (column: SortColumn) => void;
  readonly isolatedKey: string | null;
  readonly onIsolate: ((key: string) => void) | null;
  readonly onVis: (v: VisParam) => void;
  readonly onRate: () => void;
  /** Rank series by (#543): the URL's `rank`. */
  readonly onRank: (r: RankBy) => void;
  readonly onNarrow: () => void;
  readonly chartRef: RefCallback<HTMLDivElement>;
}

/** The shimmer shows once a request has been running this long (issue #63). */
export const SHIMMER_DELAY_MS = 300;

const VIS: readonly VisKind[] = [
  'line',
  'bars',
  'heatmap',
  'stat',
  'barchart',
  'pie',
  'stateTimeline',
];

function visOptions(auto: AutoVis | null): SegmentedOption<VisParam>[] {
  const autoLabel =
    auto?.vis == null
      ? t('explore.vis.autoNone')
      : t('explore.vis.auto', { vis: t(`editor.vis.${auto.vis}`) });
  return [
    { id: 'auto', label: autoLabel },
    ...VIS.map((v) => ({ id: v, label: t(`editor.vis.${v}`) })),
  ];
}

function noticeText(p: FramePlan, run: ExploreRun): string {
  switch (p.notice) {
    case 'string': {
      const r = run.shown?.result;
      return t('explore.result.string', { value: r?.kind === 'string' ? r.value : '' });
    }
    case 'noBuckets':
      return t('explore.vis.noBuckets');
    case 'tooManyTimestamps':
      return t('explore.vis.tooManyTimestamps');
    // Explore never chooses a geomap (T24-099 is step 2); no series is `NothingToDraw`.
    case 'noData':
    case 'geomap':
    case null:
      return '';
  }
}

export function ResultCard({ chartRef, ...p }: ResultCardProps): JSX.Element {
  const shown = p.run.shown;
  const { window: win } = useTimeContext();
  // A refresh over a shown result stays quiet: the chart follows it (no shimmer).
  const quiet = useFollowing() && shown !== null;
  const shimmer = useDelayedFlag(p.run.fetching && !quiet, SHIMMER_DELAY_MS);
  const empty = p.q === '';
  const rateCandidate = shown?.planned.rateCandidate === true;
  const { onRank, onView3d } = p;
  const why = shown === null || p.vis === null ? null : noDataOf(p.vis, shown.result);
  // The stable top-k note (#543): the set kept, or why the query ran per step.
  const plannedRank = shown?.planned.rank;
  const rankEntries: readonly RankEntry[] =
    plannedRank === undefined ? [] : [{ ref: 'A', rank: plannedRank }];
  const sent = shown !== null && shown.planned.query !== shown.text ? shown.planned.query : null;
  // Explore stores no unit (T22-015): `/s` after the rate rewrite, else none; a heatmap's table
  // rows are its bucket series, in the count unit.
  const units = panelUnits(undefined, p.vis ?? 'line', shown?.planned.rateApplied === true);
  const tableUnit = p.vis === 'heatmap' ? units.count : units.value;
  // The table's Last column follows the crosshair (a heatmap's hover rows are buckets, not series).
  const [hovered, onHover] = useHoveredValues();
  // #535: the chart's emphasised line and the table row under the pointer link both ways.
  const [chartKey, setChartKey] = useState<string | null>(null);
  const [rowKey, setRowKey] = useState<string | null>(null);
  // The Inspector's origin (T25 §5): Explore's query is `q`.
  const q = p.q;
  const chartUnit = p.plan?.spec?.unit ?? null;
  const { plan } = p;
  const colours = useMemo(
    () => (plan?.spec == null ? undefined : drawnColours(plan.spec, plan.data)),
    [plan],
  );
  const origin = useMemo<Omit<InspectOrigin, 'window'>>(
    () => ({
      surface: 'explore',
      panelId: null,
      title: t('explore.result.title'),
      query: q === '' ? null : { lang: 'promql', text: q },
      unit: chartUnit,
      ...(colours === undefined ? {} : { colours }),
    }),
    [q, chartUnit, colours],
  );
  const inspect = useChartInspect(origin);
  const { onInspect, onEmptyClick, onSelect } = inspect;
  // #647: the alert underlay and layer; the layer opens the list at a rule.
  const { list, chartSpec, overlay } = useChartAlerts(
    p.alertModel ?? null,
    p.plan?.spec ?? null,
    p.plan?.data ?? null,
  );
  // The bar chart (§4.4): its table view, its pick context and the pick's action. Explore never
  // filters: a click inspects, a brush selects, an empty pick clears.
  const [table, setTable] = useState(false);
  const { fromMs, toMs } = win;
  // #69 Part 1 §4.5: a single series in 3D runs the query at −1d and −7d.
  const [v3, setV3] = useState<View3dState | null>(null);
  // The chart's 3D button sits in the toolbar's action row (owner request 2026-11-30).
  const [view3d, view3dSlot] = useView3dSlot();
  // The note of merged bars stands in the toolbar (#849).
  const barsNote = useBarsNote();
  const planData = p.plan?.data ?? null;
  const layers = useComparisonLayers(p.run.runAt ?? null, {
    active: p.plan?.spec?.kind === 'line' && v3 !== null && v3.p > 0,
    seriesCount: planData?.kind === 'series' ? planData.series.length : 0,
    window: win,
    key: q,
    ...(p.run.runScope === undefined ? {} : { scope: p.run.runScope }),
  });
  const compared = useMemo<FrameData | null>(
    () =>
      planData?.kind === 'series' && layers.length > 0 ? { ...planData, comparison: layers } : null,
    [planData, layers],
  );
  const context = useMemo<Omit<BarContext, 'model'>>(
    () => ({ surface: 'explore', filters: NO_FILTERS, origin, window: { fromMs, toMs } }),
    [origin, fromMs, toMs],
  );
  const model = p.model;
  const pie = p.pie ?? null;
  const onPiePick = useCallback(
    (e: PickEvent, returnFocus: HTMLElement | null, drawn: readonly CategoryRow[]): void => {
      if (pie === null) return;
      const a = barAction(e, { ...context, model: pie, drawn });
      if (a.kind === 'click') onInspect?.(a.target, e.source, returnFocus);
      else if (a.kind === 'clear') onEmptyClick?.();
    },
    [pie, context, onInspect, onEmptyClick],
  );
  const onPick = useCallback(
    (e: PickEvent, returnFocus: HTMLElement | null): void => {
      if (model === null) return;
      const a = barAction(e, { ...context, model });
      if (a.kind === 'click') onInspect?.(a.target, e.source, returnFocus);
      else if (a.kind === 'brush') onSelect?.(a.selection, 'brush');
      else if (a.kind === 'clear') onEmptyClick?.();
    },
    [model, context, onInspect, onSelect, onEmptyClick],
  );
  return (
    <Card title={t('explore.result.card')}>
      {!empty && (
        <>
          <div className={cx(styles['toolbar'])}>
            <SegmentedControl
              label={t('explore.vis.label')}
              options={visOptions(p.auto)}
              value={p.params.vis}
              onChange={p.onVis}
            />
            {rateCandidate && (
              <ToggleButton
                className={cx(styles['chip'])}
                isSelected={p.params.rate !== 'off'}
                onChange={p.onRate}
              >
                {p.params.rate !== 'off' && <Icon name="check" />}
                {t('explore.rate.label')}
              </ToggleButton>
            )}
            <RankByField
              kind={p.params.vis}
              text={p.q}
              value={p.params.rank}
              readOnly={false}
              onChange={(rank) => {
                onRank(rank ?? 'mean');
              }}
            />
            {rankEntries.length > 0 && <PanelRankNote entries={rankEntries} />}
            {p.alerts !== undefined && (
              <ExploreAlertsTool
                alerts={p.alerts}
                unit={chartUnit}
                isOpen={list.isOpen}
                onOpenChange={list.onOpenChange}
                focusRule={list.focusRule}
              />
            )}
            <span
              className={cx(
                styles['spacer'],
                p.params.vis === 'bars' ? styles['barsNoteSlot'] : undefined,
              )}
              data-bars-note-slot=""
            >
              <BarsNote store={barsNote} />
            </span>
            {sent !== null && (
              <span className={cx(styles['sent'])} title={t('explore.sent', { query: sent })}>
                {t('explore.sent', { query: sent })}
              </span>
            )}
            <View3dTool entry={view3d} aria-label={t('chart.view3dOpen')} />
          </div>
          {shown !== null && (
            <CompletenessNotice completeness={shown.result.completeness} onNarrow={p.onNarrow} />
          )}
        </>
      )}
      <div ref={chartRef} className={cx(styles['chartHost'])} aria-busy={shimmer}>
        {shimmer && <div className={cx(styles['shimmer'])} aria-hidden="true" data-shimmer="" />}
        {empty ? (
          <EmptyState title={t('explore.metrics.empty')}>
            <p className={cx(pageStyles['muted'])}>{t('explore.metrics.emptyDetail')}</p>
          </EmptyState>
        ) : why !== null ? (
          <NothingToDraw why={why} settled={p.run.settled} fetching={p.run.fetching} />
        ) : p.vis === 'pie' && pie !== null ? (
          <div className={cx(styles['bars'])}>
            <PieChart
              model={pie}
              title={t('explore.result.title')}
              onNarrow={p.onNarrow}
              onPick={onPiePick}
              context={context}
              table={table}
              onTable={setTable}
            />
          </div>
        ) : (p.vis === 'barchart' || p.vis === 'pie') && model !== null ? (
          <div className={cx(styles['bars'])}>
            <CategoryChart
              model={model}
              title={t('explore.result.title')}
              onNarrow={p.onNarrow}
              onPick={onPick}
              context={context}
              table={table}
              onTable={setTable}
              notice={p.notice ?? null}
            />
          </div>
        ) : chartSpec?.kind === 'stateTimeline' && p.plan?.data != null && shown !== null ? (
          <StateTimelineChart
            spec={chartSpec}
            data={p.plan.data}
            {...(overlay === undefined ? {} : { overlay })}
            completeness={shown.result.completeness}
            query={q}
            fetching={p.run.fetching}
            {...(onInspect === undefined ? {} : { onInspect })}
            {...(onEmptyClick === undefined ? {} : { onEmptyClick })}
          />
        ) : p.plan === null ? null : p.plan.data !== null ? (
          <BarsNoteContext.Provider value={barsNote}>
            <View3dSlotContext.Provider value={view3dSlot}>
              <ChartFrame
                spec={chartSpec ?? p.plan.spec}
                data={compared ?? p.plan.data}
                {...(overlay === undefined ? {} : { overlay })}
                onView3d={(s) => {
                  setV3(s);
                  onView3d?.(s);
                }}
                fetching={p.run.fetching}
                onHover={onHover}
                emphasis={rowKey}
                onEmphasis={setChartKey}
                {...(onInspect === undefined ? {} : { onInspect })}
                {...(onEmptyClick === undefined ? {} : { onEmptyClick })}
              />
            </View3dSlotContext.Provider>
          </BarsNoteContext.Provider>
        ) : (
          <p className={cx(pageStyles['muted'])}>{noticeText(p.plan, p.run)}</p>
        )}
      </div>
      {!empty && p.rows.length > 0 && (
        <SeriesTable
          rows={p.rows}
          total={p.rows.length}
          sort={p.sort}
          onSort={p.onSort}
          isolatedKey={p.isolatedKey}
          onIsolate={p.onIsolate}
          swatches={p.vis !== 'heatmap'}
          unit={tableUnit}
          caption={t('explore.table.caption')}
          columns={TABLE_COLUMNS}
          maxRows={TABLE_ROWS}
          selectPanelId={null}
          hovered={p.vis === 'heatmap' ? null : hovered}
          emphasisKey={chartKey ?? rowKey}
          onRowHover={setRowKey}
        />
      )}
    </Card>
  );
}

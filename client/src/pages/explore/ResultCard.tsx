/**
 * The result of a PromQL query: the chart and beside it the table of its series (T09 §4.9), each filling the room it has.
 * Over the chart the kind of chart, the rules covering the query (#647 §4.2) and what the server sent; the chart's host is
 * always mounted, so its width is known before the first run. With `vis=barchart` it holds a `CategoryChart` with its
 * meter and table view (Shift+T); a click inspects and never filters (plan #173 Part 3b §4.4).
 */
import {
  startTransition,
  useCallback,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
  type RefCallback,
} from 'react';
import { MenuTrigger } from 'react-aria-components';
import { CategoryChart } from '../../charts/CategoryChart';
import { PieChart } from '../../charts/PieChart';
import type { PieModel } from '../../vis/pie';
import { ChartFrame } from '../../charts/ChartFrame';
import { BarsNote, BarsNoteContext, useBarsNote } from '../../charts/barsNote';
import { View3dSlotContext, useView3dSlot } from '../../charts/view3dSlot';
import { StateTimelineChart } from '../../charts/StateTimelineChart';
import { CoverageMeter } from '../../charts/CoverageMeter';
import { SeriesTable } from '../../charts/SeriesTable';
import { useHoveredValues } from '../../charts/readout';
import type {
  CategoryRow,
  FieldFormats,
  FrameData,
  PickEvent,
  View3dState,
} from '../../engine/api';
import type { ExploreAlerts } from '../../alerts/exploreAlerts';
import type { PanelAlertModel } from '../../alerts/overlays';
import { ExploreAlertsTool, useChartAlerts } from './ExploreAlerts';
import { drawnColours } from '../../vis/distinctColours';
import { useComparisonLayers } from '../../vis/useComparisonLayers';
import {
  TABLE_ROWS,
  type SeriesRow,
  type SortColumn,
  type SortState,
} from '../../explore/seriesRows';
import { earlierKey, type Merged } from '../../explore/prom/several';
import { useDelayedFlag } from '../../explore/useDelayedFlag';
import type { PlannedTop } from '../../data/decode';
import type { ExploreRun, RunOutcome } from '../../explore/useExploreRun';
import { tq } from '../../i18n/messages.promPage';
import { unitLabel } from '../../i18n/format';
import { t } from '../../i18n/t';
import type { InspectOrigin } from '../../inspector/types';
import { useChartInspect } from '../../inspector/useChartInspect';
import { Button } from '../../kit/Button';
import { cssVar } from '../../explore/query/cssVar';
import { cx } from '../../kit/cx';
import { Section } from '../../kit/Section';
import { HUES } from './browse/hues';
import { Icon } from '../../kit/Icon';
import { Menu, MenuItem } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import type { BoardFilter } from '../../state/boardParams';
import type { ExploreParams } from '../../state/exploreParams';
import { useFollowing } from '../../state/followWindow';
import { useTimeContext } from '../../state/useTimeContext';
import type { AutoVis, VisKind, VisParam } from '../../vis/autovis';
import { barAction, type BarContext } from '../../vis/barAction';
import type { BarchartModel } from '../../vis/barchart';
import type { FramePlan } from '../../vis/framePlan';
import { noDataOf } from '../../vis/noData';
import { swatchShapes } from '../../vis/style';
import type { PanelUnits } from '../../vis/units';
import type { RankBy } from '../../boards/rank';
import { View3dTool } from '../../panels/View3DButton';
import pageStyles from '../pages.module.css';
import { CompletenessNotice } from './CompletenessNotice';
import styles from './Explore.module.css';
import { NothingToDraw } from './NothingToDraw';
import { RankMenu } from './RankMenu';
import { SeriesLabels } from './SeriesLabels';
import own from './prom/PromPage.module.css';

/** Explore applies no board filters (T25-010). */
const NO_FILTERS: readonly BoardFilter[] = Object.freeze([]);

const TABLE_COLUMNS = ['last', 'mean', 'max'] as const;
const COLUMN_NAMES = {
  last: tq('column.last'),
  mean: tq('column.mean'),
  max: tq('column.max'),
} as const;

export interface ResultCardProps {
  /** At the end of the chart's tools. */
  readonly tools?: ReactNode;
  /** Over the chart: that it is read for long, or was stopped. */
  readonly over?: ReactNode;
  /** The menu of how many series show; false: the chart has none. */
  readonly shownMenu?: ReactNode;
  /** How the answer was cut to its highest series, and the button that puts all of them together. */
  readonly top?: PlannedTop | undefined;
  readonly gather?: ReactNode;
  /** How many series there are, `60 of 412` when it was cut. */
  readonly counted: string;
  readonly q: string;
  readonly params: ExploreParams;
  readonly run: ExploreRun;
  /** What is drawn: `Drawing.shown`. */
  readonly shown: RunOutcome | null;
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
  /** What the numbers of the result are in. */
  readonly units: PanelUnits;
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
  /** Rank series by (#543): the URL's `rank`. */
  readonly onRank: (r: RankBy) => void;
  readonly onNarrow: () => void;
  readonly chartRef: RefCallback<HTMLDivElement>;
  /** What came of the run; null: nothing, or an error is said elsewhere. */
  readonly status: string | null;
  /** The lines of several queries; null: there is one. */
  readonly merged?: Merged | null;
  /** The formats of its lines, when they aren't all in one unit. */
  readonly formats?: FieldFormats | null;
  /** A line is inspected: its query; null for one of an earlier time, which the Inspector can't be about. */
  readonly queryOf: (key: string) => InspectOrigin['query'];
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

const kindName = (v: VisParam, auto: AutoVis | null): string =>
  v !== 'auto'
    ? t(`editor.vis.${v}`)
    : auto?.vis == null
      ? t('explore.vis.autoNone')
      : t('explore.vis.auto', { vis: t(`editor.vis.${auto.vis}`) });

/** The kind of chart: its name, and the others in a menu. */
function KindMenu(p: {
  readonly value: VisParam;
  readonly auto: AutoVis | null;
  readonly onChange: (v: VisParam) => void;
  /** The chart has several queries: a heatmap shows the buckets of one. */
  readonly isSeveral: boolean;
}): JSX.Element {
  const name = kindName(p.value, p.auto);
  const all = (['auto', ...VIS] as const).filter((v) => !p.isSeveral || v !== 'heatmap');
  return (
    <MenuTrigger>
      <Button
        variant="ghost"
        className={cx(own['kind'])}
        aria-label={tq('kind', { kind: name })}
        data-kind-menu=""
      >
        {name}
        <Icon name="chevron-down" />
      </Button>
      <Popover placement="bottom end">
        <Menu
          aria-label={t('explore.vis.label')}
          selectionMode="single"
          selectedKeys={[p.value]}
          onAction={(id) => {
            const v = all.find((x) => x === id);
            if (v !== undefined && v !== p.value) p.onChange(v);
          }}
        >
          {all.map((v) => (
            <MenuItem key={v} id={v}>
              {kindName(v, p.auto)}
            </MenuItem>
          ))}
        </Menu>
      </Popover>
    </MenuTrigger>
  );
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

/** The row of a line; that of one of an earlier time is the row of the line now. */
const rowOf = (rows: readonly SeriesRow[], key: string | null): string | null =>
  key === null || rows.some((r) => r.key === key) ? key : earlierKey(key);

/** The sides of a range have one colour: the marks of the table tell them apart. Null: it is none. */
function rangeShapeOf(plan: FramePlan | null, rows: readonly SeriesRow[]) {
  const spec = plan?.spec;
  if (spec?.kind !== 'line' || spec.tooltip?.of === undefined) return null;
  return swatchShapes(
    spec,
    rows.map((r) => r.key),
  );
}

export function ResultCard({ chartRef, ...p }: ResultCardProps): JSX.Element {
  const { shown } = p;
  const { window: win } = useTimeContext();
  // A refresh over a shown result stays quiet: the chart follows it (no shimmer).
  const quiet = useFollowing() && shown !== null;
  const shimmer = useDelayedFlag(p.run.fetching && !quiet, SHIMMER_DELAY_MS);
  // Of the query before, while another one is worked out; once that was stopped, of another time too.
  const old =
    p.run.old !== null || (p.run.fetching && shown !== null && shown.text !== p.q) ? '' : undefined;
  const { onRank, onView3d, queryOf } = p;
  const why = shown === null || p.vis === null ? null : noDataOf(p.vis, shown.result);
  const sent = shown !== null && shown.planned.query !== shown.text ? shown.planned.query : null;
  // A heatmap's table rows are its bucket series, in the count unit.
  const tableUnit = p.vis === 'heatmap' ? p.units.count : p.units.value;
  // The table's Last column follows the crosshair (a heatmap's hover rows are buckets, not series).
  const [hovered, onHover] = useHoveredValues();
  // #535: the chart's emphasised line and the table row under the pointer link both ways.
  const [chartKey, setChartKey] = useState<string | null>(null);
  const [rowKey, setRowKey] = useState<string | null>(null);
  const onChartKey = useCallback((key: string | null) => {
    startTransition(() => {
      setChartKey(key);
    });
  }, []);
  // The Inspector's origin (T25 §5): Explore's query is `q`.
  const q = p.q;
  const chartUnit = p.plan?.spec?.unit ?? null;
  const formats = p.formats ?? null;
  const merged = p.merged ?? null;
  const { plan } = p;
  const colours = useMemo(
    () => (plan?.spec == null ? undefined : drawnColours(plan.spec, plan.data)),
    [plan],
  );
  const rangeShape = rangeShapeOf(plan, p.rows);
  const origin = useMemo<Omit<InspectOrigin, 'window'>>(
    () => ({
      surface: 'explore',
      panelId: null,
      title: t('explore.result.title'),
      query: q === '' ? null : { lang: 'promql', text: q },
      unit: chartUnit,
      ...(colours === undefined ? {} : { colours }),
      ...(formats === null ? {} : { formats }),
    }),
    [q, chartUnit, colours, formats],
  );
  const inspect = useChartInspect(origin, queryOf);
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
  const n = p.rows.length;
  const hasTable = n > 0;
  const countWords =
    n === 1 && p.counted === '1' ? tq('series.one') : tq('series.n', { n: p.counted });
  return (
    <div
      ref={cssVar('--rows', String(n))}
      className={cx(own['result'])}
      data-prom-result=""
      data-alone={hasTable ? undefined : ''}
    >
      <Section
        hue={HUES.result}
        isFilled
        isPadded
        title={t('explore.result.card')}
        count={
          <>
            {p.status !== null && (
              <span
                role="status"
                title={sent === null ? undefined : t('explore.sent', { query: sent })}
              >
                {p.status}
              </span>
            )}
            {sent !== null && (
              <span className={cx(own['srOnly'])}>{t('explore.sent', { query: sent })}</span>
            )}
          </>
        }
        undo={p.gather}
        actions={
          <>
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
            <RankMenu
              kind={p.params.vis}
              text={p.q}
              value={p.params.rank}
              planned={shown?.text === p.q ? shown.planned.rank : undefined}
              top={p.top}
              isSaid={Boolean(p.shownMenu)}
              onChange={onRank}
            />
            {p.shownMenu}
            <KindMenu
              value={merged !== null && p.params.vis === 'heatmap' ? 'auto' : p.params.vis}
              auto={p.auto}
              onChange={p.onVis}
              isSeveral={merged !== null}
            />
            <View3dTool entry={view3d} aria-label={t('chart.view3dOpen')} />
            {p.tools}
          </>
        }
      >
        <div className={cx(own['filling'])}>
          {shown !== null && (
            <CompletenessNotice completeness={shown.result.completeness} onNarrow={p.onNarrow} />
          )}
          <div
            ref={chartRef}
            className={cx(styles['chartHost'], own['host'])}
            aria-busy={shimmer}
            data-old={old}
          >
            {shimmer && (
              <div className={cx(styles['shimmer'])} aria-hidden="true" data-shimmer="" />
            )}
            {p.over}
            {why !== null ? (
              <NothingToDraw why={why} settled={p.run.settled} fetching={p.run.fetching} />
            ) : p.vis === 'pie' && pie !== null ? (
              <div className={cx(own['fill'])}>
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
              <div className={cx(own['fill'])}>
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
                    fill
                    emphasis={rowKey}
                    onEmphasis={onChartKey}
                    {...(onInspect === undefined ? {} : { onInspect })}
                    {...(onEmptyClick === undefined ? {} : { onEmptyClick })}
                  />
                </View3dSlotContext.Provider>
              </BarsNoteContext.Provider>
            ) : (
              <p className={cx(pageStyles['muted'])}>{noticeText(p.plan, p.run)}</p>
            )}
          </div>
          {planData?.kind === 'stats' && planData.coverage.drawn < planData.coverage.total && (
            <CoverageMeter coverage={planData.coverage} onNarrow={p.onNarrow} />
          )}
        </div>
      </Section>
      {hasTable && (
        <Section
          hue={HUES.result}
          isFilled
          isPadded
          title={countWords}
          actions={
            shown !== null && (
              <SeriesLabels
                title={countWords}
                result={shown.result}
                rows={p.rows}
                unit={tableUnit}
                swatches={p.vis !== 'heatmap'}
                several={merged}
              />
            )
          }
        >
          <div
            className={cx(own['filling'], own['tableCard'])}
            data-old={old}
            data-wide={(unitLabel(tableUnit) ?? '').length > 2 ? '' : undefined}
          >
            <SeriesTable
              beside
              rows={p.rows}
              total={n}
              sort={p.sort}
              onSort={p.onSort}
              isolatedKey={p.isolatedKey}
              onIsolate={p.onIsolate}
              swatches={p.vis !== 'heatmap'}
              unit={tableUnit}
              {...(rangeShape === null ? {} : { swatchShape: rangeShape })}
              formats={formats}
              caption={t('explore.table.caption')}
              captionDisplay="hidden"
              labels={{
                ...COLUMN_NAMES,
                series: tq('labels'),
              }}
              columns={TABLE_COLUMNS}
              maxRows={TABLE_ROWS}
              selectPanelId={null}
              hovered={p.vis === 'heatmap' ? null : hovered}
              emphasisKey={rowOf(p.rows, chartKey) ?? rowKey}
              onRowHover={setRowKey}
            />
          </div>
        </Section>
      )}
    </div>
  );
}

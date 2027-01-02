/**
 * Panel chrome (plan #61 Part B §4.3, plan #64 §3.7, A.11; #282 Part 2a §4.3): a 36 px header with
 * the title, the unit subtitle, a stat's state tag, the completeness badge and the tools (View in 3D, Open in Query, Full screen, Panel menu and, in
 * Edit mode, Move or resize), and the body drawn through `<ChartFrame>`. The header is the drag
 * handle in Edit mode. Tools stay in the tab order and show on hover and focus. The panel runs its
 * query through `usePanelRuns` (one run per query ref, #204) while it is in the viewport or at full screen (T07-012); a refetch
 * shows the shimmer after 300 ms (VL-015). `PanelPreview` is the panel editor's live preview (#90).
 * A line or bars body has its legend below the chart (a table, or compact on short panels) or, where
 * the panel is wide enough, at its right (#888), or a list at either (#295), with local isolation and the threshold highlights; a stat body has the chart and the threshold text,
 * and its state chip is a tag in the header (plan #64 Part B §3.9, §4.4, §4.5; #282 Part 2a §4.4).
 * A failing stat panel takes the failing state class (its ring and glow) and reports itself to the
 * board's health status line (#282 Part 2a §4.9). A LogQL stream panel's body is its `LogStream`
 * (plan #67 §3.5), loaded on demand (#752), which yields to the full screen dialog while that is
 * open: one pager, one list. A
 * widget panel (board spec v5, plan #198 Part 1 §4.2) is a `WidgetFrame` instead: no run, chart or
 * data tools.
 */
import { swatchPaint, type ColourScale } from '../../charts/colourScale';
import { usePanelTitle } from '../../boards/useShownTitle';
import { useCan } from '../../app/can';
import type { SeriesRow } from '../../explore/seriesRows';
import {
  type CSSProperties,
  forwardRef,
  memo,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ForwardedRef,
  type ReactNode,
  type RefCallback,
  type RefObject,
} from 'react';
import { MenuTrigger, RouterProvider, type ButtonProps } from 'react-aria-components';
import { Link, useHref, useNavigate } from 'react-router';
import type { DataPanelSpec, PanelSpec } from '../../api/types';
import { BoardEventsContext } from '../../boards/boardEvents';
import { useAlertsList, usePanelAlerts } from '../../alerts/boardAlerts';
import { alertedSpec, sumsOf } from '../../alerts/overlays';
import { ta } from '../../alerts/t';
import { PanelAlertsList, PanelAlertsTool } from './PanelAlerts';
import { AlertWindowPanelContext } from '../../alerts/authoring';
import { PanelAlertMenuItems, PanelAlertMount } from './PanelAlertAuthoring';
import { useReportHealth } from '../../boards/boardHealth';
import { BoardFiltersContext } from '../../boards/boardFilters';
import { BoardRunContext } from '../../boards/boardRunContext';
import { exploreHref } from '../../boards/exploreLink';
import type { LayoutOp } from '../../boards/layout';
import {
  LEGEND_ROWS,
  legendRows,
  panelFrame,
  colouredBy,
  panelView,
  type PanelView,
} from '../../boards/panelRun';
import { DEFAULT_COLUMNS } from '../../boards/legend';
import { useLegendLayout } from '../../boards/useLegendLayout';
import { isCutPanel, isNewerPanel } from '../../boards/newer';
import { logPanelPath, PANEL_PREFETCH_ROWS, streamMeta } from '../../boards/logPanel';
import { geomapOptions, instantIgnored } from '../../boards/options';
import type { PanelRun } from '../../boards/usePanelRun';
import { usePanelRuns, type PanelRuns } from '../../boards/usePanelRuns';
import { rankNotes, type RankEntry } from '../../boards/rank';
import { shownTable } from '../../boards/panelMarks';
import { shownView } from '../../boards/panelTop';
import type { Shown, ShownOf } from '../../boards/shown';
import { usePanelShown } from './usePanelShown';
import { ShownMenu } from '../../charts/ShownMenu';
import { PanelAgeNote } from './PanelAgeNote';
import {
  PanelInstantNote,
  PanelNewerNote,
  PanelUnitsNote,
  PanelStepNote,
} from './PanelInstantNote';
import { PanelWideNote } from './PanelWideNote';
import { BarsNote, BarsNoteContext, useBarsNote } from '../../charts/barsNote';
import { PanelRankNote } from './PanelRankNote';
import { primaryQuery, type RunTexts } from '../../boards/panelQueries';
import { useInViewportRef } from '../../boards/visibility';
import { GaugePanel } from './GaugePanel';
import { CategoryChart } from '../../charts/CategoryChart';
import { BeforeDrawContext, SETTLE_MS, type BeforeDraw } from '../../charts/beforeDraw';
import { HistogramChart } from '../../charts/HistogramChart';
import { PieChart } from '../../charts/PieChart';
import { StateTimelineChart } from '../../charts/StateTimelineChart';
import {
  ChartFrame,
  type ChartFrameProps,
  type FrameSize,
  type PressClaim,
} from '../../charts/ChartFrame';
import type { SeriesTableProps, SwatchEdit } from '../../charts/SeriesTable';
import { withFields } from '../../boards/columnFormat';
import { fieldInfosOf, seriesInfosOf } from '../../boards/panelFields';
import { tp } from '../../boards/t';
import type { FieldInfo, FieldSources } from '../../vis/fields';
import { SeriesTable } from '../../charts/SeriesTable';
import { useHeightLock, useHoveredValues } from '../../charts/readout';
import { statValue } from '../../data/frames';
import { LINEAR } from '../../vis/axes';
import type {
  CategoryRow,
  FrameData,
  FrameSummary,
  PickEvent,
  ThresholdState,
  Unit,
  View3dState,
} from '../../engine/api';
import { useComparisonLayers } from '../../vis/useComparisonLayers';
import { nextSort, problemRows, toggleIsolation, type SortState } from '../../explore/seriesRows';
import { useDelayedFlag } from '../../explore/useDelayedFlag';
import { useElementWidth } from '../../explore/useElementWidth';
import { lacksLimits, unjudgedText } from '../../engine/canvas2d/gaugeTiles';
import { marksTime } from '../../engine/canvas2d/layout';
import { themeColours } from '../../engine/canvas2d/palette';
import { isUnjudged } from '../../vis/mappedLooks';
import { panelGround } from '../../engine/canvas2d/statGround';
import { drawnColours } from '../../vis/distinctColours';
import { statHasTrend } from '../../engine/canvas2d/statLayout';
import { unitLabel } from '../../i18n/format';
import { t } from '../../i18n/t';
import { useInspectedPanelId } from '../../inspector/host';
import type { InspectOrigin } from '../../inspector/types';
import { useChartInspect, type ChartInspect } from '../../inspector/useChartInspect';
import { IssueChip } from '../../charts/IssueChip';
import { PanelTable } from '../../charts/PanelTable';
import { useSelection } from '../../inspector/host';
import { inTextField } from '../../kit/inTextField';
import { issueCounts, worstIssue } from '../../vis/issues';
import { styleSignature, swatchShapes } from '../../vis/style';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { EmptyState } from '../../kit/EmptyState';
import { Icon } from '../../kit/Icon';
import { IconButton } from '../../kit/IconButton';
import { Menu, MenuItem } from '../../kit/Menu';
import { NoData } from '../../kit/NoData';
import { Popover } from '../../kit/Popover';
import { LazyLogStream, preloadLogStream } from '../../logs/LazyLogStream';
import { nothingIn } from '../../logs/useKeptEmpty';
import { patternsCompleteness, usePatternEntry, type PatternsState } from '../../logs/patternCache';
import type { BoardFilter } from '../../state/boardParams';
import { useFollowing } from '../../state/followWindow';
import { usePhone } from '../../state/usePhone';
import { useTimeContext } from '../../state/useTimeContext';
import { StateEncoding, type State } from '../../theme/stateEncoding';
import { useResolvedTheme } from '../../theme/useResolvedTheme';
import { barAction, type BarAction, type BarContext } from '../../vis/barAction';
import { formatOf } from '../../vis/fieldFormat';
import {
  crossed,
  displayText,
  nextStep,
  SEVERITY,
  stateOf as thresholdState,
  type Thresholds,
  stepsInForce,
} from '../../vis/thresholds';
import styles from './Board.module.css';
import { BoardModeContext } from './boardMode';
import { ThresholdDragLayer } from './ThresholdDragLayer';
import { AlertLayer, type PanelChartAlerts } from './AlertLayer';
import { usePanelAlertModel } from './usePanelAlertModel';
import { LegendCompact } from './LegendCompact';
import { LegendList } from './LegendList';
import { useHeldOrder } from './useHeldOrder';
import { panelCard } from './panelCard';
import { PanelFullScreen } from './PanelFullScreen';
import { View3dSlotContext, useView3dSlot } from '../../charts/view3dSlot';
import { View3dTool } from '../../panels/View3DButton';
import { StatNote, StatNoteContext, StatNotes, useSmallStack, useStatNote } from './statNotes';
import { PanelTitles } from './PanelTitles';
import { PanelNotices } from './PanelNotices';
import { PanelAbout } from './PanelAbout';
import { PanelBoundary, PanelBroken } from './PanelBoundary';
import { WidgetFrame } from './WidgetFrame';
import { GeoMapBody } from './GeoMapBody';
import { LegendSwatch, rowColourKeys, type OnSeriesColour } from './LegendSwatch';
import { TablePanelBody, type PanelTableBody } from './TablePanelBody';
import type { GeomapOptions } from '../../vis/geo/frame';
import { isMadeUp } from '../../vis/madeUp';
import { panelUnits } from '../../vis/units';
import { isWidgetPanel } from '../../widgets/kinds';

/** The shimmer's delay (VL-015). */
const SHIMMER_MS = 300;

const KEY_OPS: Readonly<Record<string, readonly [LayoutOp, LayoutOp]>> = {
  ArrowLeft: ['left', 'narrower'],
  ArrowRight: ['right', 'wider'],
  ArrowUp: ['up', 'shorter'],
  ArrowDown: ['down', 'taller'],
};

/** The layout op of an arrow key on the Move or resize button: arrows move, Shift+arrows resize. */
export function keyOp(e: {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}): LayoutOp | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  const ops = KEY_OPS[e.key];
  return ops === undefined ? null : ops[e.shiftKey ? 1 : 0];
}

/** `data-panel-state`: the view kind, or the message's state; a bar chart, a map and a table are a `frame`. */
function stateOf(v: PanelView): string {
  if (v.kind === 'message') return v.state;
  // A log list, a map and a table say "No data" themselves (#888).
  if (v.kind === 'stream' && nothingIn(v.stream.state)) return 'noData';
  if ((v.kind === 'geomap' || v.kind === 'table') && v.noData === true) return 'noData';
  return v.kind === 'category' ||
    v.kind === 'bargauge' ||
    v.kind === 'geomap' ||
    v.kind === 'table' ||
    v.kind === 'pie' ||
    v.kind === 'histogram'
    ? 'frame'
    : v.kind;
}

/** `data-panel-vis`: the drawn kind of a frame or a bar chart; none for the other views. */
function visOf(v: PanelView): string | undefined {
  if (
    v.kind === 'geomap' ||
    v.kind === 'table' ||
    v.kind === 'bargauge' ||
    v.kind === 'pie' ||
    v.kind === 'histogram'
  ) {
    return v.kind;
  }
  return v.kind === 'frame' ? v.vis : v.kind === 'category' ? 'barchart' : undefined;
}

/** The age of the panel's newest value (#865), in its header and beside Close at full screen. */
const ageNote = (p: DataPanelSpec, view: PanelView, run: PanelRun): ReactNode => (
  <PanelAgeNote vis={visOf(view)} options={p.vis.options} result={run.outcome?.result} />
);

/** What a geomap body needs of its panel (plan #234 Part 3 §4.7). */
export interface PanelGeo {
  readonly panelId: string;
  readonly options: GeomapOptions;
  readonly thresholds: Thresholds | null;
  readonly run: PanelRun;
  readonly unit: Unit;
  /** The panel's legend name template (#204): the marks' names; null = the full label set. */
  readonly legendFormat: string | null;
  /** False in the editor preview (§4.1). */
  readonly inspectorSource?: boolean;
}

/** A geomap panel's body props: its options with their defaults, thresholds, run and unit. */
export function panelGeo(panel: DataPanelSpec, run: PanelRun, inspectorSource = true): PanelGeo {
  return {
    panelId: panel.id,
    options: geomapOptions(panel.vis.options),
    thresholds: stepsInForce(panel.vis),
    run,
    // The panel's unit (T22-015): its stored unit, rated after the rewrite; else `/s` or none.
    unit: panelUnits(panel.vis, 'geomap', run.outcome?.planned.rateApplied === true).value,
    legendFormat: panel.vis.legendFormat ?? null,
    inspectorSource,
  };
}

/** The host's last non-empty size, held above `ChartFrame` across its unmounts (#90). */
export type SizeMemo = { current: FrameSize | null };

type FrameView = Extract<PanelView, { kind: 'frame' }>;

/** A legend cell's highlight: watch, degraded or failing; ok, unknown and none show none (§4.5). */
function legendState(t: Thresholds, v: number | null): ThresholdState | null {
  const s = thresholdState(t, v);
  return s === 'watch' || s === 'degraded' || s === 'failing' ? s : null;
}

/**
 * The panel of a single stat takes its tile's ground (`background`), so header and tile are one block
 * (T22 §4.2). The attribute turns the header's text; the colours go in through CSSOM.
 */
function useStatGround(view: PanelView) {
  const theme = useResolvedTheme();
  if (view.kind !== 'frame' || view.spec.kind !== 'stat') return {};
  const ground = panelGround(themeColours(theme), view.spec, view.data);
  return ground === null
    ? {}
    : {
        'data-stat-ground': '',
        style: { '--stat-ground': ground.colour, '--stat-on': ground.text } as CSSProperties,
      };
}

/** The unit of a stat's one tile, which its thresholds are in: its own, else the panel's (T28-003). */
const tileUnit = ({ spec, stat }: FrameView): Unit =>
  formatOf(spec.kind === 'stat' ? spec.fieldFormat : undefined, stat?.all[0]?.key ?? '', spec.unit)
    .unit;

/** The step that a stat tile's threshold text shows, and whether its value has crossed it (§4.4). */
function statStep(t: Thresholds, view: FrameView) {
  const raw = statValue(view.data);
  const v = Number.isFinite(raw) ? raw : null;
  const hit = v === null ? null : crossed(t, v);
  return { hit, step: hit ?? nextStep(t, v) } as const;
}

/** The tile kinds (ADR-0051, ADR-0057): the stat, the gauge and the bullet. */
const isTileVis = (v: string): boolean => v === 'stat' || v === 'gauge' || v === 'bullet';

/**
 * What a panel of tiles says of itself (§4.4, T22-023): of the states that its tiles show, by thresholds or by value
 * mappings (T28-005), every tile before the cap. One tile: its state. Several: the worst of watch, degraded and
 * failing; else Unknown, when one is; else ok, only when at least one has a value and every one with a value is ok; else
 * there is no state, or Unknown under thresholds, which judge every value. But a tile whose state gave way to a mapped
 * series colour is known: for it alone there is no state. A tile that thresholds are not about (#565) doesn't count; one whose
 * percents have no limits (#422) keeps the panel from ok.
 */
export function panelHealth(view: PanelView): State | null {
  if (view.kind !== 'frame' || !isTileVis(view.vis)) return null;
  const { spec, stat, thresholds } = view;
  if (stat === undefined) {
    const v = statValue(view.data);
    return thresholdState(thresholds, Number.isFinite(v) ? v : null);
  }
  const judged = stat.all.filter(
    (x) =>
      x.state !== null ||
      (spec.kind === 'gauge' || spec.kind === 'bullet'
        ? unjudgedText(spec, x.key) === null
        : !isUnjudged(x)),
  );
  const valued = judged.filter((x) => Number.isFinite(x.value));
  if (judged.length === 0) return null;
  if (stat.all.length === 1) return judged[0]?.state ?? null;
  let worst: ThresholdState | null = null;
  for (const { state: s } of judged)
    if (
      (s === 'watch' || s === 'degraded' || s === 'failing') &&
      (worst === null || SEVERITY[s] > SEVERITY[worst])
    )
      worst = s;
  if (worst !== null) return worst;
  // Without any value: Unknown where thresholds judge one, the panel's or its own.
  const of = valued.length === 0 ? judged : valued;
  if (of.some((x) => x.state === 'unknown')) return 'unknown';
  // Someone asked for a judgement of these that can't be made: the panel isn't ok for the others alone.
  const open = stat.all.some(
    (x) =>
      x.state === null &&
      (spec.kind === 'gauge' || spec.kind === 'bullet' ? lacksLimits(spec, x.key) : isUnjudged(x)),
  );
  return !open && valued.length > 0 && valued.every((x) => x.state === 'ok') ? 'ok' : null;
}

/**
 * A grid's problems (T22-023 (b)): `■ 3 failing · ◐ 2 watch`, worst first, zero counts left out;
 * null when no tile is non-OK or the stat is one tile.
 */
export function statIssues(view: PanelView): string | null {
  // A gauge's or bullet's counts are its issue chip's (above the tiles), not the header's.
  if (view.kind !== 'frame' || view.vis !== 'stat') return null;
  if (view.stat === undefined || view.stat.all.length < 2) return null;
  const parts: string[] = [];
  for (const s of ['failing', 'degraded', 'watch'] as const) {
    const n = view.stat.all.filter((x) => x.state === s).length;
    if (n > 0) parts.push(`${StateEncoding[s].glyph} ${String(n)} ${s}`);
  }
  return parts.length === 0 ? null : parts.join(' · ');
}

/** The unit beside a panel's title; none where every value is written with it, so the title has the room. */
function headUnit(view: PanelView): string | null {
  if (view.kind !== 'frame' && view.kind !== 'histogram') return null;
  if (view.kind === 'frame' && VALUE_KINDS.has(view.spec.kind)) return null;
  return unitLabel(view.spec.unit);
}
const VALUE_KINDS: ReadonlySet<string> = new Set(['stat', 'gauge', 'bullet']);

/**
 * The stat tile (§3.9, §4.4; #282 Part 2a): the chart fills the body, and the threshold text is
 * the subline over it, under the value; the chip is the header's tag.
 */
function StatStack({
  t: th,
  view,
  chart,
  cellRef,
}: {
  t: Thresholds | null;
  view: FrameView;
  chart: ReactNode;
  cellRef: RefObject<HTMLDivElement | null>;
}) {
  // The threshold text names one stat tile's value: a grid's tiles carry their own states, and a
  // gauge's or bullet's bands and glyphs show them.
  const one = view.stat === undefined || view.stat.all.length <= 1;
  // A state that a value mapping gives has no step to name.
  const mapped = view.stat?.all[0]?.mapped === true;
  const s = th === null || !one || mapped || view.vis !== 'stat' ? null : statStep(th, view);
  const stat = view.stat;
  // A gauge's or bullet's grid (T22-023 (b)): the issue chip goes to the first worst tile.
  const stackRef = useRef<HTMLDivElement>(null);
  const small = useSmallStack(stackRef);
  // A gauge's or bullet's table view (T22-034): Shift+T flips it, as the bar gauge's.
  const tileTable = view.vis !== 'stat' && stat !== undefined;
  const [table, setTable] = useState(false);
  const selection = useSelection();
  const selectedKeys = useMemo(() => new Set(selection?.keys ?? []), [selection]);
  useEffect(() => {
    const root = stackRef.current;
    if (root === null || !tileTable) return;
    const onKey = (e: KeyboardEvent): void => {
      if (!e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key !== 'T' && e.key !== 't') return;
      if (inTextField(e.target)) return;
      e.preventDefault();
      setTable((on) => !on);
    };
    root.addEventListener('keydown', onKey);
    return () => {
      root.removeEventListener('keydown', onKey);
    };
  }, [tileTable]);
  // Focus follows the swap: the grid when it opens, the first tile when it closes.
  const shownTable = useRef(table);
  useEffect(() => {
    if (shownTable.current === table) return;
    shownTable.current = table;
    const root = stackRef.current;
    const to = table
      ? root?.querySelector<HTMLElement>('[role=grid]')
      : root?.querySelector<HTMLElement>('[data-stat-tile][tabindex="0"]');
    to?.focus();
  }, [table]);
  const counts =
    view.vis !== 'stat' &&
    stat !== undefined &&
    stat.all.length > 1 &&
    (th !== null || stat.all.some((x) => x.state !== null))
      ? issueCounts(stat.all.map((x) => x.state))
      : null;
  return (
    <div
      ref={stackRef}
      className={cx(styles['statStack'])}
      data-stat-stack=""
      data-trend={
        view.spec.kind === 'stat' && statHasTrend(view.spec.graphMode, view.data) ? '' : undefined
      }
      data-issues={counts !== null && worstIssue(counts) !== null ? '' : undefined}
    >
      {counts !== null && (
        <IssueChip
          counts={counts}
          onFocusWorst={(state) => {
            stackRef.current
              ?.querySelector<HTMLElement>(`[data-stat-tile][data-state="${state}"]`)
              ?.focus();
          }}
        />
      )}
      <div ref={cellRef} className={cx(styles['chartCell'])}>
        {tileTable && table ? (
          <PanelTable
            rows={stat.rows}
            title={view.spec.title}
            selected={selectedKeys}
            onClose={() => {
              setTable(false);
            }}
          />
        ) : (
          chart
        )}
      </div>
      {stat !== undefined && (
        <StatNotes coverage={stat.coverage} baselineFailed={stat.baselineFailed} small={small} />
      )}
      {th !== null && s?.step != null && (
        <p
          className={cx(
            styles['statThreshold'],
            s.hit === null ? undefined : StateEncoding[s.hit.state].className,
          )}
          data-stat-threshold=""
          data-crossed={s.hit === null ? undefined : ''}
          data-on-state={
            view.spec.kind === 'stat' && view.spec.colourMode === 'background' ? '' : undefined
          }
        >
          <span aria-hidden="true">{StateEncoding[s.step.state].glyph}</span>{' '}
          {displayText(th, s.step, tileUnit(view))}
        </p>
      )}
    </div>
  );
}

/**
 * A chart frame titled with the panel's current title (a rename shows at once). It shows the
 * panel's Loading until the engine has drawn it, and a new frame is sized from `sizeMemo` (#90).
 * Line and bars stack the legend under the chart or have it beside; stat has the chart with the threshold text over
 * it (§3.9; #282 Part 2a). The isolation and a press on a legend's header are this instance's own, never saved.
 * Memoised: a board change that leaves a panel's view and title alone (an edit to another panel,
 * opening the editor) does not render its chart or legend again. The board's event markers come
 * from `BoardEventsContext` (plan #64 Part C).
 */
/** What a legend's swatches need to set a colour: the panel, where its series came from, and the edit. */
interface LegendColouring {
  readonly panel: DataPanelSpec;
  readonly sources: FieldSources | undefined;
  /** A pie's fields without its field configuration: its slices by their names before any display name. */
  readonly slices: () => readonly FieldInfo[] | null;
  readonly onColour: OnSeriesColour;
  /** The editor's preview: editable whatever the mode of the board behind. */
  readonly preview: boolean;
  readonly busy: boolean;
}

/** The buttons over the swatches of a time chart's or a pie's legend, in Edit mode and in the editor's preview (T28-004). */
function useSwatchEdit(
  view: FrameView | PieView,
  edit: boolean,
  c: LegendColouring | undefined,
  hintId: string,
  onClosed: () => void,
): SwatchEdit | undefined {
  const drawn = view.kind === 'pie' || view.spec.kind === 'line';
  const on = c !== undefined && (edit || c.preview) && drawn;
  const sources = c?.sources;
  const slices = c?.slices;
  const infos = useMemo(() => {
    if (!on) return [];
    return view.kind === 'pie' ? (slices?.() ?? []) : seriesInfosOf(view, sources);
  }, [on, view, sources, slices]);
  if (!on) return undefined;
  return {
    rowKeys: rowColourKeys(hintId),
    button: (r) => {
      const series = infos.find((f) => f.key === r.key);
      return (
        series !== undefined &&
        !isMadeUp(r.key) && (
          <LegendSwatch
            name={r.name}
            panel={c.panel}
            series={series}
            all={infos}
            onColour={c.onColour}
            busy={c.busy}
            onClosed={onClosed}
          />
        )
      );
    },
  };
}

/** The inspect props a board panel passes down (absent at full screen and in the preview). */
export type PanelInspect = Pick<ChartFrameProps, 'onInspect' | 'onEmptyClick'> &
  Pick<ChartInspect, 'onSelect'>;

const PanelChart = memo(function PanelChart({
  title,
  view,
  sizeMemo,
  inspect,
  selectPanelId,
  query,
  thresholdPanel,
  alerts,
  colouring,
}: {
  title: string;
  view: FrameView;
  sizeMemo: SizeMemo | undefined;
  inspect: PanelInspect | undefined;
  selectPanelId: string | undefined;
  query: string;
  thresholdPanel: DataPanelSpec | undefined;
  alerts: PanelChartAlerts | undefined;
  colouring: LegendColouring | undefined;
}) {
  const [isolatedKey, setIsolatedKey] = useState<string | null>(null);
  const hintId = useId();
  // A press on a header goes before the board's own sort, until that one changes (#888, T22-019).
  const [pressed, setPressed] = useState<{
    readonly over: string;
    readonly sort: SortState;
  } | null>(null);
  const stored = view.legend.mode === 'hidden' ? null : view.legend.sort;
  const over = stored === null ? '' : `${stored.column} ${stored.direction}`;
  if (pressed !== null && pressed.over !== over) setPressed(null);
  const sort = pressed !== null && pressed.over === over ? pressed.sort : stored;
  const [hovered, onHover] = useHoveredValues();
  // #535: the chart's emphasised line and the legend row under the pointer link both ways.
  const [chartKey, setChartKey] = useState<string | null>(null);
  const [legendKey, setLegendKey] = useState<string | null>(null);
  const legendRef = useRef<HTMLDivElement>(null);
  const [stackRef, layout, measured] = useLegendLayout(view.legend);
  const beside = layout.place === 'beside' ? layout.width : null;
  // While hovering, a legend below keeps its height: a resized chart would end its own hover.
  useHeightLock(legendRef, hovered !== null && beside === null);
  // The board's markers (plan #64 Part C §3.8): one reference for every panel.
  const { markers } = useContext(BoardEventsContext);
  const cellRef = useRef<HTMLDivElement>(null);
  const rows = legendRows(view.result, view.legendFormat, view.spec);
  const legend = view.legend.mode !== 'hidden' && rows.length > 0;
  const placement =
    beside !== null ? 'right' : view.legend.mode === 'list' ? ('bottom' as const) : undefined;
  // The chart cell is smaller than the body by the legend (a stat's fills it): its size
  // goes into the memo in the commit, before the chart's mount effect pre-sizes from it, so a
  // re-created chart is sized once and draws in its first frame (#90, ADR-0019).
  const structure = `${view.vis}|${String(legend)}|${view.legend.mode}|${placement ?? ''}|${String(layout.place === 'below' && layout.compact)}|${String(measured)}|${String(view.thresholds !== null)}`;
  // The legend's own width beside the chart, before the chart's cell is measured below. Its element may be another
  // one after any render.
  useLayoutEffect(() => {
    const el = legendRef.current;
    if (beside === null) el?.style.removeProperty('--beside');
    else el?.style.setProperty('--beside', String(beside));
  });
  const ownMemo = useRef<FrameSize | null>(null);
  const memo = sizeMemo ?? ownMemo;
  // eslint-disable-next-line react-hooks/immutability -- the memo is the caller's ref, kept for the chart's pre-size (#90)
  useLayoutEffect(() => {
    const el = cellRef.current;
    if (el === null) return;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) memo.current = { width: r.width, height: r.height };
  }, [structure, memo]);
  // A new result without the isolated series shows all again.
  const isolation =
    isolatedKey !== null && rows.some((r) => r.key === isolatedKey) ? isolatedKey : null;
  const frame = useMemo(() => panelFrame(view, isolation), [view, isolation]);
  // Drag-to-create over a line's or bars' display thresholds (#673 §4.5); a board line panel's
  // linked rules (#526 part B §4.1), none in Edit mode.
  const mode = useContext(BoardModeContext);
  const { kind } = frame.spec;
  const alerted = mode === 'edit' || !marksTime(kind) ? undefined : alerts;
  // Bars of several series are stacked: the axis has their sum, which no condition compares. A log volume's
  // are counts of lines, which none does either.
  const sums = sumsOf(frame.spec, frame.data);
  const underlay = alerted?.model.underlay;
  // The renderer's part of the alerts (tint, areas, the lanes' band, the problem pass).
  const spec = useMemo(
    () => alertedSpec({ ...frame.spec, title }, underlay, sums),
    [frame.spec, title, underlay, sums],
  );
  // #69 Part 1 §4.5: a single series in 3D runs the panel query at −1d and −7d.
  const [v3, setV3] = useState<View3dState | null>(null);
  // T30-007: the frame's colour scale: the legend's swatches at each series' Last value.
  const [colourScale, setColourScale] = useState<ColourScale | null>(null);
  const { window: win } = useTimeContext();
  const layers = useComparisonLayers(view.compare ?? null, {
    active: spec.kind === 'line' && v3 !== null && v3.p > 0,
    seriesCount: frame.data.kind === 'series' ? frame.data.series.length : 0,
    window: win,
    key: selectPanelId ?? title,
    ...(view.compareScope === undefined ? {} : { scope: view.compareScope }),
  });
  const data = useMemo<FrameData>(
    () =>
      frame.data.kind === 'series' && layers.length > 0
        ? { ...frame.data, comparison: layers }
        : frame.data,
    [frame.data, layers],
  );
  // T27-009 (c): the problem series lead the legend's ties and show ⚠.
  const problem = kind === 'line' ? alerted?.model.problemKeys : undefined;
  const sorted = useMemo(() => problemRows(rows, sort, problem), [rows, sort, problem]);
  const [ordered, hold] = useHeldOrder(
    sorted,
    sort === null ? '' : `${sort.column} ${sort.direction}`,
  );
  const swatchEdit = useSwatchEdit(view, mode === 'edit', colouring, hintId, hold.onPointerLeave);
  // A stat's value target carries its chip's state (plan #192 §3).
  const baseInspect = inspect?.onInspect;
  const onInspect = useMemo<ChartFrameProps['onInspect']>(() => {
    // A grid's tile targets carry their own states (`StatTiles`).
    const grid = view.data.kind === 'stats' && view.data.tiles.length > 1;
    if (baseInspect !== undefined && (view.vis === 'line' || view.vis === 'bars'))
      // Nobody can be asked about a side of a range, or about what the others add up to.
      return (target, ...rest) => {
        if (!('key' in target) || target.key === null || !isMadeUp(target.key))
          baseInspect(target, ...rest);
      };
    if (baseInspect === undefined || view.vis !== 'stat' || grid) return baseInspect;
    return (target, source, returnFocus) => {
      baseInspect(
        target.type === 'value' ? { ...target, state: panelHealth(view) } : target,
        source,
        returnFocus,
      );
    };
  }, [baseInspect, view]);
  // A gauge's or bullet's tile brush (T22-034): the keys as the page selection.
  const select = inspect?.onSelect;
  const onBrushKeys = useMemo(
    () =>
      select === undefined || (view.vis !== 'gauge' && view.vis !== 'bullet')
        ? undefined
        : (keys: readonly string[]) => {
            select({ keys: [...keys], fromMs: null, toMs: null }, 'brush');
          },
    [select, view.vis],
  );
  const scale =
    spec.kind === 'line' ? (spec.axes?.find((a) => a.side === 'left')?.scale ?? LINEAR) : LINEAR;
  const overlay = useMemo(() => {
    const drag =
      (kind === 'line' || kind === 'bars') &&
      thresholdPanel !== undefined &&
      (stepsInForce(thresholdPanel.vis)?.steps.length ?? 0) > 0
        ? thresholdPanel
        : undefined;
    if (drag === undefined && alerted === undefined) return undefined;
    return (s: FrameSummary, claim: PressClaim) => (
      <>
        {alerted !== undefined && (
          <AlertLayer
            model={alerted.model}
            summary={s}
            scale={scale}
            axis={sums || s.binned?.by === 'sum' ? null : 'y'}
            panelId={alerted.panelId}
            onOpenRule={alerted.onOpenRule}
            claimRef={claim}
          />
        )}
        {drag !== undefined && (
          <ThresholdDragLayer panel={drag} summary={s} scale={scale} editing={mode === 'edit'} />
        )}
      </>
    );
  }, [thresholdPanel, alerted, scale, mode, sums, kind]);
  const chart = (
    <ChartFrame
      fill
      spec={spec}
      data={data}
      {...(overlay === undefined ? {} : { overlay })}
      onView3d={setV3}
      onColourScale={setColourScale}
      pending={<p className={cx(styles['message'])}>{t('panel.loading')}</p>}
      sizeMemo={memo}
      events={markers}
      {...(view.stale === undefined ? {} : { stale: view.stale })}
      fetching={view.fetching === true}
      onHover={onHover}
      emphasis={legendKey}
      onEmphasis={setChartKey}
      legendFormat={view.legendFormat}
      {...(onInspect === undefined ? {} : { onInspect })}
      {...(inspect?.onEmptyClick === undefined ? {} : { onEmptyClick: inspect.onEmptyClick })}
      {...(onBrushKeys === undefined ? {} : { onBrushKeys })}
    />
  );
  if (view.vis === 'heatmap') return chart;
  // A state timeline (#170): its own legend, pager and meter under the chart, and its table.
  if (spec.kind === 'stateTimeline') {
    return (
      <StateTimelineChart
        fill
        spec={spec}
        data={frame.data}
        completeness={view.result.completeness}
        query={query}
        pending={<p className={cx(styles['message'])}>{t('panel.loading')}</p>}
        sizeMemo={memo}
        events={markers}
        fetching={view.fetching === true}
        legendFormat={view.legendFormat}
        {...(overlay === undefined ? {} : { overlay })}
        {...(selectPanelId === undefined ? {} : { panelId: selectPanelId })}
        {...(inspect?.onInspect === undefined ? {} : { onInspect: inspect.onInspect })}
        {...(inspect?.onEmptyClick === undefined ? {} : { onEmptyClick: inspect.onEmptyClick })}
      />
    );
  }
  if (isTileVis(view.vis)) {
    return <StatStack t={view.thresholds} view={view} chart={chart} cellRef={cellRef} />;
  }
  const th = view.thresholds;
  // #565: each swatch in its series' own style.
  // Isolating one changes none of them.
  const swatchShape = swatchShapes(
    view.spec,
    rows.map((r) => r.key),
  );
  const table: SeriesTableProps = {
    swatchEdit,
    caption: t('panel.legend.caption'),
    captionDisplay: 'hidden',
    columns: view.legend.mode === 'table' ? view.legend.columns : DEFAULT_COLUMNS,
    maxRows: LEGEND_ROWS,
    swatches: true,
    onIsolate: (key) => {
      setIsolatedKey(toggleIsolation(isolation, key));
    },
    ...(th === null ? {} : { cellState: (v: number | null) => legendState(th, v) }),
    sort,
    onSort: (c) => {
      setPressed({ over, sort: nextSort(sort, c) });
    },
    ...(selectPanelId === undefined ? {} : { selectPanelId }),
    unit: spec.unit,
    // Each row in its field format (#421, ADR-0071).
    formats: spec.kind === 'line' ? (spec.fieldFormat ?? null) : null,
    rows: ordered,
    total: rows.length,
    isolatedKey: isolation,
    hovered,
    ...(colourScale === null
      ? {}
      : { swatchPaint: (r: SeriesRow) => swatchPaint(colourScale, r.last) }),
    ...(swatchShape === null || colourScale !== null ? {} : { swatchShape }),
    emphasisKey: chartKey ?? legendKey,
    onRowHover: setLegendKey,
  };
  return (
    <div
      ref={stackRef}
      className={cx(styles['frameStack'])}
      data-legend={view.legend.mode}
      data-legend-placement={placement}
    >
      {/* The chart mounts once the stack is measured, so the legend layout is final (see above). */}
      <div ref={cellRef} className={cx(styles['chartCell'])}>
        {measured ? chart : null}
      </div>
      {legend &&
        (view.legend.mode === 'list' ? (
          <LegendList
            ref={legendRef}
            table={table}
            hold={hold}
            right={beside !== null}
            value={view.legend.value}
          />
        ) : beside !== null ? (
          <div
            ref={legendRef}
            className={cx(styles['legend'])}
            data-panel-legend="table"
            data-placement="right"
            {...hold}
          >
            <SeriesTable {...table} beside />
          </div>
        ) : layout.place === 'below' && !layout.compact ? (
          <div ref={legendRef} className={cx(styles['legend'])} data-panel-legend="table" {...hold}>
            <SeriesTable {...table} />
          </div>
        ) : (
          <LegendCompact ref={legendRef} table={table} hold={hold} />
        ))}
      {swatchEdit !== undefined && (
        <span id={hintId} hidden>
          {tp('colour.key')}
        </span>
      )}
    </div>
  );
});

/**
 * A category view's session state and actions (plan #173 Part 3b §4.3); a histogram reads the same
 * toggles and origin (ADR-0045), and inspects through its own body.
 */
export interface PanelCategory {
  readonly ghost: boolean;
  readonly anomaly: boolean;
  readonly table: boolean;
  /** Absent: Shift+T does nothing (the editor preview). */
  readonly onTable?: (on: boolean) => void;
  readonly origin: Omit<InspectOrigin, 'window'>;
  /** A pick's decided action (`barAction`) and the pick; absent in the editor preview. */
  readonly onPick?: (a: BarAction, e: PickEvent, returnFocus: HTMLElement | null) => void;
}

type CategoryView = Extract<PanelView, { kind: 'category' }>;

const NO_FILTERS: readonly BoardFilter[] = Object.freeze([]);
const NO_RANKS: readonly RankEntry[] = Object.freeze([]);
const NO_NAMES: readonly string[] = [];
const NO_WIDE: PanelRuns['wide'] = [];

/**
 * A saved bar chart's body (plan #173 Part 3b §4.3): `CategoryChart` with the panel's session state,
 * its pick context (the board's filters, the origin and the Context window) and the pick decided by
 * `barAction`. A failed baseline draws no ghost and shows the note. Memoised on stable props.
 */
const CategoryPanel = memo(function CategoryPanel({
  title,
  view,
  sizeMemo,
  onNarrow,
  category,
  alerts,
}: {
  title: string;
  view: CategoryView;
  sizeMemo: SizeMemo | undefined;
  onNarrow: () => void;
  category: PanelCategory | undefined;
  alerts: PanelChartAlerts | undefined;
}) {
  const board = useContext(BoardFiltersContext);
  const mode = useContext(BoardModeContext);
  const { single, spec } = view.model;
  // The alert line across the bars (#646): a condition compares single values, not a mean, a sum or a count.
  const axis = !single ? null : spec.orientation === 'horizontal' ? 'x' : 'y';
  const overlay = useMemo(
    () =>
      alerts === undefined || mode === 'edit'
        ? undefined
        : (s: FrameSummary) => <AlertLayer {...alerts} summary={s} scale={LINEAR} axis={axis} />,
    [alerts, mode, axis],
  );
  const filters = board?.filters ?? NO_FILTERS;
  const { window: win } = useTimeContext();
  const { fromMs, toMs } = win;
  const origin = category?.origin;
  const context = useMemo<Omit<BarContext, 'model'> | undefined>(
    () =>
      origin === undefined
        ? undefined
        : { surface: 'board', filters, origin, window: { fromMs, toMs } },
    [origin, filters, fromMs, toMs],
  );
  const decide = category?.onPick;
  const model = view.model;
  const onPick = useMemo(
    () =>
      decide === undefined || context === undefined
        ? undefined
        : (e: PickEvent, returnFocus: HTMLElement | null): void => {
            decide(barAction(e, { ...context, model }), e, returnFocus);
          },
    [decide, context, model],
  );
  return (
    <CategoryChart
      model={model}
      title={title}
      onNarrow={onNarrow}
      {...(sizeMemo === undefined ? {} : { sizeMemo })}
      {...(onPick === undefined ? {} : { onPick })}
      {...(context === undefined ? {} : { context })}
      ghost={(category?.ghost ?? false) && !view.baselineFailed}
      anomaly={category?.anomaly ?? false}
      table={category?.table ?? false}
      {...(category?.onTable === undefined ? {} : { onTable: category.onTable })}
      baselineFailed={view.baselineFailed}
      notice={view.notice ?? null}
      {...(overlay === undefined ? {} : { overlay })}
    />
  );
});

type PieView = Extract<PanelView, { kind: 'pie' }>;

/**
 * A saved pie's body (#175): `PieChart` with the panel's table state and pick context, the pick
 * decided by `barAction` with the drawn wedges (an aggregate inspects its members and filters
 * nothing). Memoised on stable props.
 */
const nothing = (): void => undefined;

const PiePanel = memo(function PiePanel({
  title,
  view,
  sizeMemo,
  onNarrow,
  category,
  colouring,
}: {
  title: string;
  view: PieView;
  sizeMemo: SizeMemo | undefined;
  onNarrow: () => void;
  category: PanelCategory | undefined;
  colouring: LegendColouring | undefined;
}) {
  const hintId = useId();
  const edit = useContext(BoardModeContext) === 'edit';
  const swatchEdit = useSwatchEdit(view, edit, colouring, hintId, nothing);
  const board = useContext(BoardFiltersContext);
  const filters = board?.filters ?? NO_FILTERS;
  const { window: win } = useTimeContext();
  const { fromMs, toMs } = win;
  const origin = category?.origin;
  const context = useMemo<Omit<BarContext, 'model'> | undefined>(
    () =>
      origin === undefined
        ? undefined
        : { surface: 'board', filters, origin, window: { fromMs, toMs } },
    [origin, filters, fromMs, toMs],
  );
  const decide = category?.onPick;
  const model = view.model;
  // The drawn wedges are the fit's (`other (n)` among them): `barAction` finds an aggregate there.
  const onPick = useMemo(
    () =>
      decide === undefined || context === undefined
        ? undefined
        : (e: PickEvent, returnFocus: HTMLElement | null, drawn: readonly CategoryRow[]): void => {
            decide(barAction(e, { ...context, model, drawn }), e, returnFocus);
          },
    [decide, context, model],
  );
  return (
    <>
      <PieChart
        model={model}
        swatchEdit={swatchEdit}
        title={title}
        onNarrow={onNarrow}
        {...(sizeMemo === undefined ? {} : { sizeMemo })}
        {...(onPick === undefined ? {} : { onPick })}
        {...(context === undefined ? {} : { context })}
        table={category?.table ?? false}
        {...(category?.onTable === undefined ? {} : { onTable: category.onTable })}
      />
      {swatchEdit !== undefined && (
        <span id={hintId} hidden>
          {tp('colour.key')}
        </span>
      )}
    </>
  );
});

interface PanelBodyProps {
  /**
   * The board panel whose display thresholds take drag-to-create handles (#673 §4.5); absent at
   * full screen, in the preview and in the alert window.
   */
  thresholdPanel?: DataPanelSpec;
  /**
   * A board line panel's linked rules as its chart draws them (#526 part B): the board panel and
   * full screen; absent in the preview and the alert window.
   */
  alerts?: PanelChartAlerts | undefined;
  /** A category view's state and actions; absent: all off, no pick. */
  category?: PanelCategory;
  /** A table panel's refs, options and actions (#414); absent: a table view shows nothing. */
  table?: PanelTableBody;
  /** A geomap panel's options, run and unit; absent: a geomap view shows nothing. */
  geo?: PanelGeo;
  title: string;
  view: PanelView;
  /** Kept by the caller (board panel, full screen, preview), above the chart (#90). */
  sizeMemo?: SizeMemo;
  onNarrow: () => void;
  /** The panel's full screen is open: its stream shows there only (plan #67 §3.5). */
  streamHidden?: boolean;
  /** The board panel's inspect props (T25-005); absent at full screen and in the preview. */
  inspect?: PanelInspect;
  /** The legend table's Select toggles select for this panel (T25-016). */
  selectPanelId?: string;
  /** The panel's expanded query: a state timeline's key memory context (T21-008 (b)). */
  query?: string;
}

/** The views a chart draws, whose first draw takes the place of "No data" (#888). */
const CHARTS: ReadonlySet<PanelView['kind']> = new Set([
  'frame',
  'category',
  'pie',
  'bargauge',
  'histogram',
]);

type MessageView = Extract<PanelView, { kind: 'message' }>;

function MessageBody({ view }: { view: MessageView }) {
  return view.state === 'noData' ? (
    <NoData text={view.text} detail={view.detail ?? null} large={view.large === true} />
  ) : (
    <p className={cx(styles['message'])}>{view.text}</p>
  );
}

/**
 * A panel's body. When data come back to a panel that said "No data", that stays until the chart has
 * drawn (`BeforeDrawContext`): no "Loading" and no bare panel in between.
 */
export function PanelBody(p: PanelBodyProps) {
  const { view } = p;
  const empty = view.kind === 'message' && view.state === 'noData' ? view : null;
  const [was, setWas] = useState<MessageView | null>(null);
  // The chart has drawn over it, and settles.
  const [settling, setSettling] = useState(false);
  if (empty !== null) {
    if (was?.text !== empty.text || was.detail !== empty.detail) setWas(empty);
    if (settling) setSettling(false);
  } else if (was !== null && !CHARTS.has(view.kind)) {
    setWas(null);
    setSettling(false);
  }
  const before = useMemo<BeforeDraw | null>(
    () =>
      was === null
        ? null
        : {
            node: settling ? null : <MessageBody view={was} />,
            drawn: () => {
              setSettling(true);
            },
          },
    [was, settling],
  );
  const settles = settling && was !== null;
  useEffect(() => {
    if (!settles) return;
    const id = setTimeout(() => {
      setWas(null);
      setSettling(false);
    }, SETTLE_MS);
    return () => {
      clearTimeout(id);
    };
  }, [settles]);
  return (
    <BeforeDrawContext.Provider value={before}>
      <ViewBody {...p} />
    </BeforeDrawContext.Provider>
  );
}

function ViewBody({
  title,
  view,
  sizeMemo,
  onNarrow,
  streamHidden = false,
  inspect,
  selectPanelId,
  category,
  geo,
  table,
  query,
  thresholdPanel,
  alerts,
}: PanelBodyProps) {
  const { panel: coloured, onColour, preview = false, busy = false } = table ?? {};
  const sources = table?.run.outcome?.sources;
  // A line reads its series off its view: a new run alone draws no line chart again.
  const pieRun = coloured?.vis.kind === 'pie' ? table?.run : undefined;
  const colouring = useMemo<LegendColouring | undefined>(() => {
    if (coloured === undefined || onColour === undefined) return undefined;
    if (coloured.vis.kind !== 'line' && pieRun === undefined) return undefined;
    const slices = (): readonly FieldInfo[] | null =>
      pieRun === undefined
        ? null
        : fieldInfosOf(panelView(pieRun, withFields(coloured.vis, undefined), ''), sources);
    return { panel: coloured, sources, slices, onColour, preview, busy };
  }, [coloured, pieRun, sources, onColour, preview, busy]);
  switch (view.kind) {
    case 'stream': {
      const s = view.stream;
      return streamHidden ? (
        <p className={cx(styles['message'])}>{t('panel.logs.fullScreen')}</p>
      ) : (
        <div className={cx(styles['streamBody'])}>
          <LazyLogStream
            pager={s.pager}
            label={t('panel.logs.label', { title })}
            wrap={s.wrap}
            rowLabels={s.rowLabels}
            level={s.level}
            onWrapChange={s.setWrap}
            minimap={s.minimap}
            onMinimapChange={s.setMinimap}
            prettify={s.prettify}
            onPrettifyChange={s.setPrettify}
            dedupe={s.dedupe}
            onDedupeChange={s.setDedupe}
            mode={s.mode}
            onModeChange={s.setMode}
            patternBaseline={s.patternBaseline}
            onPatternBaselineChange={s.setPatternBaseline}
            patternsApi={s.patternsApi}
            onDirectionChange={s.setDirection}
            onRerun={s.rerun}
            prefetchRows={PANEL_PREFETCH_ROWS}
            {...(inspect?.onInspect === undefined ? {} : { onInspect: inspect.onInspect })}
          />
        </div>
      );
    }
    case 'frame':
      return (
        <PanelChart
          colouring={colouring}
          title={title}
          view={view}
          sizeMemo={sizeMemo}
          inspect={inspect}
          selectPanelId={selectPanelId}
          query={query ?? ''}
          thresholdPanel={thresholdPanel}
          alerts={alerts}
        />
      );
    case 'category':
      return (
        <CategoryPanel
          title={title}
          view={view}
          sizeMemo={sizeMemo}
          onNarrow={onNarrow}
          category={category}
          alerts={alerts}
        />
      );
    case 'pie':
      return (
        <PiePanel
          title={title}
          view={view}
          sizeMemo={sizeMemo}
          onNarrow={onNarrow}
          category={category}
          colouring={colouring}
        />
      );
    case 'bargauge':
      return (
        <GaugePanel
          title={title}
          view={view}
          sizeMemo={sizeMemo}
          onNarrow={onNarrow}
          category={category}
        />
      );
    case 'histogram':
      return (
        <HistogramChart
          panelId={category?.origin.panelId ?? title}
          spec={view.spec}
          options={view.options}
          series={view.series}
          source={view.source}
          query={view.query}
          origin={
            category?.origin ?? { surface: 'board', panelId: null, title, query: null, unit: null }
          }
          {...(sizeMemo === undefined ? {} : { sizeMemo })}
          ghost={category?.ghost ?? false}
          anomaly={category?.anomaly ?? false}
          table={category?.table ?? false}
          {...(category?.onTable === undefined ? {} : { onTable: category.onTable })}
        />
      );
    case 'geomap':
      return geo === undefined ? null : (
        <GeoMapBody
          {...geo}
          title={title}
          fill
          {...(sizeMemo === undefined ? {} : { sizeMemo })}
          {...(inspect?.onInspect === undefined ? {} : { onInspect: inspect.onInspect })}
        />
      );
    case 'table':
      return table === undefined ? null : <TablePanelBody {...table} />;
    case 'loading':
      return <p className={cx(styles['message'])}>{t('panel.loading')}</p>;
    case 'message':
      return <MessageBody view={view} />;
    case 'error':
      return (
        <EmptyState title={t('error.generic')}>
          <div className={cx(styles['panelError'])}>
            <p role="alert" className={cx(styles['panelErrorDetail'])}>
              {view.detail}
            </p>
            {view.narrow && (
              <Button variant="ghost" onPress={onNarrow}>
                {t('explore.narrow')}
              </Button>
            )}
          </div>
        </EmptyState>
      );
  }
}

/**
 * The completeness badge shows with any frame, bar chart or message view of an outcome (§4.2); a
 * LogQL stream panel's is its pager's (plan #67 §3.4), with its stream view too, and while Patterns
 * is shown the patterns answer's (`patterns`, #376 §4.3; none while it loads, fails or is the
 * loaded source).
 */
function noticesOf(run: PanelRun, view: PanelView, patterns: PatternsState) {
  // A bar chart's header badge too (PRF-031): its meter shows the detail under the bars.
  const drawn =
    view.kind === 'frame' ||
    view.kind === 'category' ||
    view.kind === 'histogram' ||
    view.kind === 'pie' ||
    view.kind === 'bargauge' ||
    view.kind === 'message';
  if (run.stream !== null) {
    if (view.kind === 'stream' && run.stream.mode === 'patterns') {
      return patternsCompleteness(patterns);
    }
    return drawn || view.kind === 'stream' ? streamMeta(run.stream.state).completeness : null;
  }
  return run.outcome !== null && drawn ? run.outcome.result.completeness : null;
}

/**
 * A line frame's `{style, axes}` as JSON (`styleSignature`), else no attribute: on the editor's
 * preview and the board panel, so a test sees the preview draw what the saved spec draws (#411 §4.4).
 */
function styleAttr(view: PanelView): string | undefined {
  return view.kind === 'frame' ? (styleSignature(view.spec) ?? undefined) : undefined;
}

/**
 * The editor's live preview (#90): the panel's header text and body, from the editor's run.
 * `bodyRef` measures the preview body (the run's width when the panel has none yet).
 */
export const PanelPreview = memo(function PanelPreview({
  panel,
  run,
  refs,
  ranks = NO_RANKS,
  badSteps = NO_NAMES,
  wide = NO_WIDE,
  bodyRef,
  onColumn,
  onColour,
}: {
  panel: DataPanelSpec;
  run: PanelRun;
  /** Each ref's own run (a table's join, #414); absent: the run as ref A. */
  refs?: PanelTableBody['refs'];
  /** The stable top-k note's entries (#543); absent: none. */
  ranks?: readonly RankEntry[];
  /** The variables of the step's settings that hold no duration (ADR-0092); absent: none. */
  badSteps?: readonly string[];
  /** The variables taken as every value of the label (#888 A3f); absent: none. */
  wide?: PanelRuns['wide'];
  bodyRef?: RefCallback<HTMLDivElement>;
  /** Sets a table column's name and format from its header (#888); absent: read only. */
  onColumn?: PanelTableBody['onColumn'];
  /** Sets a series' colour from its swatch in the legend (T28-004); absent: read only. */
  onColour?: OnSeriesColour;
}) {
  const { dispatch } = useTimeContext();
  const title = usePanelTitle(panel);
  const view = useMemo(() => {
    const whole = colouredBy(panelView(run, panel.vis, title, 'preview'), panel.title);
    return shownView(whole, panel.vis.shown ?? 'all', panel.vis, run.outcome?.sources).view;
  }, [run, panel.vis, title, panel.title]);
  const previewRefs = useMemo(() => {
    const all = refs ?? [{ ref: 'A' as const, run }];
    return panel.vis.kind !== 'table'
      ? all
      : (shownTable(all, panel.vis.shown ?? 'all', panel.vis)?.refs ?? all);
  }, [refs, run, panel.vis]);
  const barsNote = useBarsNote();
  // The preview has no badge for a cut or warned query.
  const statNote = useStatNote(false);
  // The preview host's size, across message states (Appendix C §C.2).
  const frameSize = useRef<FrameSize | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;
    // Same API and box as ChartFrame's observer (content box), so both write equal values.
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r !== undefined && r.width > 0 && r.height > 0) {
        frameSize.current = { width: r.width, height: r.height };
      }
    });
    ro.observe(host);
    return () => {
      ro.disconnect();
    };
  }, []);
  const onNarrow = useCallback(() => {
    dispatch({ type: 'zoom', dir: 'in' });
  }, [dispatch]);
  const unit = headUnit(view);
  const health = panelHealth(view);
  const ground = useStatGround(view);
  // A bar chart previews with its pick context and no pick (plan #173 Part 3b §4.3).
  const category = useMemo<PanelCategory>(
    () => ({
      ghost: false,
      anomaly: false,
      table: false,
      origin: { surface: 'board', panelId: panel.id, title, query: null, unit: null },
    }),
    [panel.id, title],
  );
  return (
    <section
      className={cx(styles['panel'], styles['preview'])}
      aria-label={t('editor.preview')}
      data-panel-preview=""
      data-panel-state={stateOf(view)}
      data-panel-vis={visOf(view)}
      data-panel-style={styleAttr(view)}
      data-stat-state={health ?? undefined}
      {...ground}
    >
      <div className={cx(styles['panelHeader'])}>
        <PanelTitles
          heading="p"
          title={title}
          untitled={panel.title === ''}
          unit={unit}
          state={health}
          issues={statIssues(view)}
          titleData={{ 'data-preview-title': '' }}
        >
          <PanelRankNote entries={ranks} />
          <PanelStepNote names={badSteps} />
          <PanelWideNote all={wide} />
          <PanelInstantNote shown={instantIgnored(panel.vis, primaryQuery(panel).lang)} />
          <PanelUnitsNote shown={view.kind === 'frame' && view.unitsNote === true} />
          <BarsNote store={barsNote} />
          {ageNote(panel, view, run)}
        </PanelTitles>
        <StatNote store={statNote} title={title} />
        <PanelAbout description={panel.description} title={title} />
      </div>
      <div ref={bodyRef} className={cx(styles['body'])} data-preview-body="">
        <div ref={hostRef} className={cx(styles['previewHost'])} data-preview-host="">
          <PanelBoundary of={view} fallback={(again) => <PanelBroken again={again} />}>
            <StatNoteContext.Provider value={statNote}>
              <BarsNoteContext.Provider value={barsNote}>
                <PanelBody
                  title={title}
                  view={view}
                  sizeMemo={frameSize}
                  onNarrow={onNarrow}
                  category={category}
                  geo={panelGeo(panel, run, false)}
                  table={{
                    panel,
                    title,
                    refs: previewRefs,
                    run,
                    inspectorSource: false,
                    preview: true,
                    ...(onColumn === undefined ? {} : { onColumn }),
                    ...(onColour === undefined ? {} : { onColour }),
                  }}
                />
              </BarsNoteContext.Provider>
            </StatNoteContext.Provider>
          </PanelBoundary>
        </div>
      </div>
    </section>
  );
});

/** The header; the drag handle in Edit mode (the board mode, not a prop: #111). */
export function PanelHeader({ children }: { children: ReactNode }) {
  const phone = usePhone();
  const drags = useContext(BoardModeContext) === 'edit' && !phone;
  return (
    <div className={cx(styles['panelHeader'])} data-drag-handle={drags ? '' : undefined}>
      {children}
    </div>
  );
}

/** Move or resize, in Edit mode only (the board mode, not a prop: #111); not on a phone, which shows no layout. */
export function PanelLayoutTool({
  title,
  readOnly,
  onKeyDown,
}: {
  title: string;
  readOnly: boolean;
  onKeyDown: NonNullable<ButtonProps['onKeyDown']>;
}) {
  const mode = useContext(BoardModeContext);
  const phone = usePhone();
  if (mode !== 'edit' || phone) return null;
  return (
    <Button
      variant="ghost"
      className={cx(styles['tool'])}
      aria-label={t('panel.layout', { title })}
      isDisabled={readOnly}
      onKeyDown={onKeyDown}
    >
      <Icon name="move" />
    </Button>
  );
}

export interface PanelFrameProps {
  panel: PanelSpec;
  tenant: string;
  /** A save is in flight: the layout button, Duplicate and Remove are disabled. */
  readOnly: boolean;
  selected: boolean;
  /** §4.4: the edited panel's run texts by ref (the dialog's, #204); else the saved texts run. */
  runTexts?: RunTexts;
  /** The edited panel's runs of the same text (plan #67 §3.5). */
  runSeq?: number;
  /** The edited panel's Query field failed to load an import: its run is degraded (#147). */
  runDegraded?: boolean;
  onEdit: (id: string) => void;
  onKeyOp: (id: string, op: LayoutOp) => void;
  onDuplicate: (id: string) => void;
  onRemove: (id: string) => void;
  /** Writes a panel's `vis` from its body (a table's sort, filters and columns in Edit mode, #414). */
  onVis?: (id: string, vis: DataPanelSpec['vis']) => void;
  /** Writes a table column's name and format from its header, in Edit mode (#888). */
  onColumn?: NonNullable<PanelTableBody['onColumn']>;
  /** Sets a series' colour from its swatch in the legend, in Edit mode (T28-004). */
  onColour?: OnSeriesColour;
  /** Added to the root's class. */
  className?: string;
}

function assignRef<T>(ref: ForwardedRef<T>, value: T | null): void {
  if (typeof ref === 'function') ref(value);
  else if (ref !== null) ref.current = value;
}

/**
 * A board panel: a widget's `WidgetFrame`, else a data panel's `DataPanelFrame` (plan #198 Part 1
 * §4.2). Memoised (#111): a board state change that leaves a panel's props alone (entering Edit
 * mode, opening the panel editor, an edit to another panel) does not render it. The page passes
 * stable callbacks, the draft keeps the objects of the panels an edit does not touch, and the mode
 * reaches only the Edit chrome, through `BoardModeContext`.
 *
 * Behind its own open editor (`runTexts`), a panel follows an edit in a render of its own, after the
 * dialog's, so one edit never draws the form, the preview and the panel in one task (#864). New
 * run texts bring the latest spec at once: a Run is not late, and a removed query never runs again.
 */
export const PanelFrame = memo(
  forwardRef<HTMLElement, PanelFrameProps>(function PanelFrame(props, ref) {
    const settled = useDeferredValue(props);
    const { runTexts, runSeq } = props;
    const follows =
      runTexts !== undefined && settled.runTexts === runTexts && settled.runSeq === runSeq;
    const shown = follows ? settled : props;
    const panel = shown.panel;
    // One that only a newer version can draw has the widget's frame too: it runs no query.
    return (
      <PanelBoundary
        of={panel}
        fallback={(again) => <WidgetFrame {...shown} panel={panel} ref={ref} again={again} />}
      >
        {isWidgetPanel(panel) || isNewerPanel(panel) ? (
          <WidgetFrame {...shown} panel={panel} ref={ref} />
        ) : (
          <DataPanel {...shown} panel={panel} ref={ref} />
        )}
      </PanelBoundary>
    );
  }),
);

/** With few series, all of which show, there is little to choose: the menu comes with the tools. */
const isQuiet = (of: ShownOf, shown: Shown, ranks: readonly RankEntry[]): boolean =>
  shown === 'all' && of.n <= 10 && ranks.length === 0;

/** A data panel: its run, header tools and chart body (today's panel, before widgets). */
const DataPanelFrame = forwardRef<
  HTMLElement,
  Omit<PanelFrameProps, 'panel'> & { panel: DataPanelSpec }
>(function DataPanelFrame(
  {
    panel,
    tenant,
    readOnly,
    selected,
    runTexts,
    runSeq,
    runDegraded,
    onEdit,
    onKeyOp,
    onDuplicate,
    onRemove,
    onVis,
    onColumn,
    onColour,
    className,
  },
  ref,
) {
  const headingId = useId();
  const mayEdit = useCan('board.write');
  const { search, dispatch } = useTimeContext();
  const navigate = useNavigate();
  const [full, setFull] = useState(false);
  // A bar chart's session toggles (plan #173 Part 3b §4.3): shared by the body and full screen.
  const [ghost, setGhost] = useState(false);
  const [anomaly, setAnomaly] = useState(false);
  const [table, setTable] = useState(false);
  // The root element, for the board's viewport tracker.
  const [el, setEl] = useState<HTMLElement | null>(null);
  // Observed as the root attaches (#649): a panel in view runs on the render after its mount.
  const [viewportRef, visible] = useInViewportRef();
  const [bodyRef, widthPx] = useElementWidth<HTMLDivElement>();
  // The body's 3D chart reports to the header's 3D tool (owner request 2026-11-30).
  const [view3d, view3dSlot] = useView3dSlot();
  // The note of merged bars stands in the header (#849).
  const barsNote = useBarsNote();
  const statNote = useStatNote(true);
  const { widths } = useContext(BoardRunContext);
  // The panel's alert window shows its chart (#527 §4.2): the run goes on while it is open.
  const alertWindow = useContext(AlertWindowPanelContext) === panel.id;
  // The last known width stays in the store across a remount (a refused drop resets the grid), so
  // the preview keeps sharing the panel's key while the new body is measured.
  useEffect(() => {
    if (widthPx !== null) widths.set(panel.id, widthPx);
  }, [widths, panel.id, widthPx]);
  const { run, primary, refs, ranks, badSteps, wide } = usePanelRuns({
    tenant,
    panel,
    ...(runTexts === undefined ? {} : { texts: runTexts }),
    enabled: visible || full || alertWindow,
    widthPx,
    // The panel behind its open editor: the preview runs (plan #67 §3.3).
    editing: runTexts !== undefined,
    ...(runSeq === undefined ? {} : { runSeq }),
    degraded: runDegraded ?? false,
    ghost,
  });
  // A LogQL stream panel starts the log stream's chunk as it mounts, beside its first query (#752).
  const streamPanel =
    primaryQuery(panel).lang === 'logql' && logPanelPath(panel.vis.kind) === 'stream';
  useEffect(() => {
    if (streamPanel) preloadLogStream();
  }, [streamPanel]);
  const title = usePanelTitle(panel);
  const whole = useMemo(
    () => colouredBy(panelView(run, panel.vis, title), panel.title),
    [run, panel.vis, title, panel.title],
  );
  const [shown, onShown] = usePanelShown(panel);
  const sources = run.outcome?.sources;
  const { view, of: ofView } = useMemo(
    () => shownView(whole, shown, panel.vis, sources),
    [whole, shown, panel.vis, sources],
  );
  const ofTable = useMemo(
    () => (panel.vis.kind === 'table' ? shownTable(refs, shown, panel.vis) : null),
    [refs, shown, panel.vis],
  );
  const shownOf = ofTable?.of ?? ofView;
  const shownMenu = shownOf !== null && (
    <ShownMenu
      {...shownOf}
      value={shown}
      title={title}
      note={rankNotes(ranks).join(' · ')}
      onChange={onShown}
    />
  );
  const geo = useMemo(() => panelGeo(panel, run), [panel, run]);
  // A refresh over a shown outcome stays quiet: the chart follows it (no shimmer).
  const quiet = useFollowing() && run.outcome !== null;
  const shimmer = useDelayedFlag(run.fetching && !quiet, SHIMMER_MS);
  // The shown baseline's patterns (#376 §4.3): read on every render, so the badge follows an answer
  // with no pager event; a new pager resubscribes.
  const patterns = usePatternEntry(run.stream?.pager ?? null, run.stream?.patternBaseline ?? '7d');
  const notices = useMemo(() => noticesOf(run, view, patterns), [run, view, patterns]);
  // The body's size, across message states and remounts of its chart (#90); full screen holds its own.
  const frameSize = useRef<FrameSize | null>(null);
  // The alert window's chart keeps its own (#527).
  const alertSize = useRef<FrameSize | null>(null);
  const unit = headUnit(view);
  // A stat's state (#282 Part 2a): the header tag, the failing ring and glow, the board's count.
  const health = panelHealth(view);
  const ground = useStatGround(view);
  useReportHealth(panel.id, health === 'failing');
  const g = panel.grid;
  // The first data ref's text (#204): never an expression listed before it. The board's label
  // filters ride along: Explore applies them (#193).
  const boardFilters = useContext(BoardFiltersContext)?.filters ?? NO_FILTERS;
  const explore = exploreHref(tenant, panel, search, primary.expanded, boardFilters);
  // The Inspector's origin (T25 §5), memoised on its fields so the chart's props stay stable.
  const lang = primaryQuery(panel).lang;
  const expanded = primary.expanded;
  const originUnit =
    view.kind === 'frame' || view.kind === 'histogram'
      ? view.spec.unit
      : view.kind === 'geomap'
        ? geo.unit
        : view.kind === 'bargauge'
          ? view.model.spec.unit
          : null;
  // A line's field formats (#421): the Inspector reads each series in its own.
  const originFormats =
    view.kind === 'frame' && view.spec.kind === 'line' ? (view.spec.fieldFormat ?? null) : null;
  const originColours = useMemo(
    () => (view.kind === 'frame' ? drawnColours(view.spec, view.data) : undefined),
    [view],
  );
  const origin = useMemo<Omit<InspectOrigin, 'window'>>(
    () => ({
      surface: 'board',
      panelId: panel.id,
      title,
      query: expanded === null ? null : { lang, text: expanded },
      unit: originUnit,
      ...(originFormats === null ? {} : { formats: originFormats }),
      ...(originColours === undefined ? {} : { colours: originColours }),
    }),
    [panel.id, title, expanded, lang, originUnit, originFormats, originColours],
  );
  const inspect = useChartInspect(origin);
  const inspected = useInspectedPanelId() === panel.id;
  // The linked rules (#526): the header badge and list, and the menu's "Alerts (n)".
  const alertRules = usePanelAlerts(panel.id);
  // Part B: the chart's alert layer opens the list at a rule; closing it returns focus there.
  const {
    isOpen: alertsOpen,
    focusRule,
    onOpenRule,
    onOpenChange: onAlertsOpenChange,
  } = useAlertsList();
  const alertModel = usePanelAlertModel(
    alertRules,
    view.kind === 'frame' ? view.spec.unit : view.kind === 'category' ? view.model.spec.unit : null,
    run.outcome,
    view.kind === 'category' || (view.kind === 'frame' && marksTime(view.spec.kind)),
  );
  const chartAlerts = useMemo(
    () => (alertModel === null ? undefined : { model: alertModel, panelId: panel.id, onOpenRule }),
    [alertModel, panel.id, onOpenRule],
  );
  // At full screen the list opens over the dialog, anchored at its opener (the chip or the
  // timeline), which keeps focus and its active option when the list closes.
  const fullList = useAlertsList();
  const onOpenRuleFull = fullList.onOpenRule;
  const fullAlerts = useMemo(
    () =>
      alertModel === null
        ? undefined
        : { model: alertModel, panelId: panel.id, onOpenRule: onOpenRuleFull },
    [alertModel, panel.id, onOpenRuleFull],
  );
  const onNarrow = useCallback(() => {
    dispatch({ type: 'zoom', dir: 'in' });
  }, [dispatch]);
  // The coverage meter's Narrow opens Explore with the panel's query, else zooms (T22-006).
  const onCategoryNarrow = useCallback(() => {
    if (explore === null) dispatch({ type: 'zoom', dir: 'in' });
    else void navigate(explore);
  }, [explore, dispatch, navigate]);
  const board = useContext(BoardFiltersContext);
  const setFilter = board?.setFilter;
  const { onInspect, onSelect, onEmptyClick } = inspect;
  /** A bar pick's action (§4.3); `fullScreen` closes the modal before it inspects. */
  const act = useCallback(
    (fullScreen: boolean, a: BarAction, e: PickEvent, returnFocus: HTMLElement | null): void => {
      switch (a.kind) {
        case 'click': {
          let to = returnFocus;
          if (fullScreen) {
            // The modal makes the Inspector inert: close it, then inspect from the panel.
            setFull(false);
            to = el?.querySelector<HTMLElement>('[data-bar-list]') ?? el;
          }
          onInspect?.(a.target, e.source, to);
          if (a.filter !== null) setFilter?.(a.filter.key, a.filter.value);
          return;
        }
        case 'brush':
          onSelect?.(a.selection, 'brush');
          return;
        case 'clear':
          onEmptyClick?.();
          return;
        case 'none':
          return;
      }
    },
    [el, onInspect, onSelect, onEmptyClick, setFilter],
  );
  const bodyCategory = useMemo<PanelCategory>(
    () => ({
      ghost,
      anomaly,
      table,
      onTable: setTable,
      origin,
      onPick: (a, e, rf) => {
        act(false, a, e, rf);
      },
    }),
    [ghost, anomaly, table, origin, act],
  );
  const fullCategory = useMemo<PanelCategory>(
    () => ({
      ...bodyCategory,
      onPick: (a, e, rf) => {
        act(true, a, e, rf);
      },
    }),
    [bodyCategory, act],
  );
  const categoryLang =
    view.kind === 'category' || view.kind === 'pie' || view.kind === 'histogram' ? view.lang : null;
  const isHistogram = view.kind === 'histogram';
  // A pie has no baseline ghost (T22 §4.3: compare parts in the table view); a histogram takes the
  // toggle and draws nothing for it (T21-015).
  const ghostLang = view.kind === 'category' || view.kind === 'histogram' ? view.lang : null;
  // A bar gauge has the table view, without the baseline ghost or the anomaly toggle (#415).
  const tableLang = categoryLang ?? (view.kind === 'bargauge' ? view.lang : null);
  const tableBody = useMemo<PanelTableBody>(
    () => ({
      panel,
      title,
      refs: ofTable?.refs ?? refs,
      run,
      inspectorSource: true,
      ...(onVis === undefined ? {} : { onVis }),
      ...(onColumn === undefined ? {} : { onColumn }),
      ...(onColour === undefined ? {} : { onColour, busy: readOnly }),
      ...(onInspect === undefined ? {} : { onInspect }),
    }),
    [panel, title, refs, ofTable, run, onVis, onColumn, onColour, readOnly, onInspect],
  );

  // Beside a rule's form the chart is only read, in Edit mode too.
  const alertTable = useMemo<PanelTableBody>(() => {
    const read = { ...tableBody, refs, inspectorSource: false };
    delete read.onColour;
    return read;
  }, [tableBody, refs]);

  // Stable (#596): a new callback each render is detached and attached again on every commit, and
  // its state update then queued a render after every commit.
  const rootRef = useCallback(
    (node: HTMLElement | null): void => {
      assignRef(ref, node);
      viewportRef(node);
      if (node !== null) setEl(node);
    },
    [ref, viewportRef],
  );

  const onLayoutKey = (e: Parameters<NonNullable<ButtonProps['onKeyDown']>>[0]): void => {
    const op = keyOp(e);
    if (op === null) {
      // Other keys (Tab, the board keys) carry on to their handlers.
      e.continuePropagation();
      return;
    }
    e.preventDefault();
    onKeyOp(panel.id, op);
  };

  return (
    <section
      ref={rootRef}
      className={cx(
        styles['panel'],
        health === 'failing' && StateEncoding.failing.className,
        className,
      )}
      aria-labelledby={headingId}
      // The Inspector's focus fallback when its return target is gone (T25-008).
      tabIndex={-1}
      data-panel={panel.id}
      data-panel-id={panel.id}
      data-inspector-origin={inspected ? '' : undefined}
      data-grid={[g.x, g.y, g.w, g.h].join(',')}
      data-vis={panel.vis.kind}
      data-panel-state={stateOf(view)}
      data-panel-vis={visOf(view)}
      data-panel-style={styleAttr(view)}
      data-selected={selected ? '' : undefined}
      data-stat-state={health ?? undefined}
      {...ground}
      // #304 §4.2: `held` (the range store), `bypass` (today's single request) or `off`.
      data-store={run.store}
      // Part B §4.3: 0 a fill from other steps, 1 the view's own step; absent without an outcome.
      data-rank={run.rank ?? undefined}
    >
      <PanelHeader>
        <PanelTitles
          heading="h3"
          id={headingId}
          title={title}
          untitled={panel.title === ''}
          unit={unit}
          state={health}
          issues={statIssues(view)}
        >
          {notices !== null && (
            <PanelNotices title={title} completeness={notices} onNarrow={onNarrow} />
          )}
          {shownOf === null && <PanelRankNote entries={ranks} />}
          <PanelNewerNote shown={isCutPanel(panel)} />
          <PanelStepNote names={badSteps} />
          <PanelWideNote all={wide} />
          <PanelInstantNote shown={instantIgnored(panel.vis, lang)} />
          <PanelUnitsNote shown={view.kind === 'frame' && view.unitsNote === true} />
          <BarsNote store={barsNote} />
          {ageNote(panel, view, run)}
        </PanelTitles>
        {/* Always shown (#526): the tools appear on hover and focus only. */}
        <PanelAlertsTool
          panelId={panel.id}
          title={title}
          unit={originUnit}
          isOpen={alertsOpen}
          onOpenChange={onAlertsOpenChange}
          focusRule={focusRule}
        />
        {/* The menu stands at the end, where the tools never cover it. */}
        <div
          className={cx(styles['headEnd'])}
          data-head-end={
            shownOf === null ? 'none' : isQuiet(shownOf, shown, ranks) ? 'quiet' : 'menu'
          }
        >
          <div className={cx(styles['tools'])}>
            <View3dTool
              entry={view3d}
              aria-label={t('panel.view3d', { title })}
              origin={() => el}
            />
            {explore === null ? (
              <IconButton
                icon="square-arrow-out-up-right"
                aria-label={t('panel.explore', { title })}
                isDisabled
              />
            ) : (
              <Link
                to={explore}
                className={cx(styles['tool'])}
                aria-label={t('panel.explore', { title })}
              >
                <Icon name="square-arrow-out-up-right" />
              </Link>
            )}
            <IconButton
              icon="maximize-2"
              aria-label={t('panel.fullScreen', { title })}
              onPress={() => {
                setFull(true);
              }}
            />
            <RouterProvider
              navigate={(to) => {
                void navigate(to);
              }}
              useHref={useHref}
            >
              <MenuTrigger>
                <IconButton
                  icon="ellipsis"
                  aria-label={t('panel.menu', { title })}
                  data-panel-menu=""
                />
                <Popover placement="bottom end">
                  <Menu aria-label={t('panel.menu', { title })}>
                    {mayEdit && (
                      <>
                        <MenuItem
                          id="edit"
                          onAction={() => {
                            onEdit(panel.id);
                          }}
                        >
                          {t('panel.editPanel')}
                        </MenuItem>
                        <MenuItem
                          id="duplicate"
                          isDisabled={readOnly}
                          onAction={() => {
                            onDuplicate(panel.id);
                          }}
                        >
                          {t('panel.duplicate')}
                        </MenuItem>
                        <MenuItem
                          id="remove"
                          isDisabled={readOnly}
                          onAction={() => {
                            onRemove(panel.id);
                          }}
                        >
                          {t('panel.remove')}
                        </MenuItem>
                      </>
                    )}
                    <MenuItem
                      id="explore"
                      {...(explore === null ? { isDisabled: true } : { href: explore })}
                    >
                      {t('panel.openExplore')}
                    </MenuItem>
                    <MenuItem
                      id="copy"
                      onAction={() => {
                        // On the gesture (T08-021); a refused clipboard leaves nothing to undo.
                        navigator.clipboard
                          .writeText(primaryQuery(panel).text)
                          .catch(() => undefined);
                      }}
                    >
                      {t('panel.copyQuery')}
                    </MenuItem>
                    {alertRules.length > 0 && (
                      <MenuItem
                        id="alerts"
                        onAction={() => {
                          onOpenRule(null);
                        }}
                      >
                        {ta('alerts.overlay.menu', { n: alertRules.length })}
                      </MenuItem>
                    )}
                    <PanelAlertMenuItems panel={panel} />
                    {tableLang !== null && (
                      <MenuItem
                        id="table"
                        onAction={() => {
                          setTable((on) => !on);
                        }}
                      >
                        {t(table ? 'panel.menu.chart' : 'panel.menu.table')}
                      </MenuItem>
                    )}
                    {ghostLang === 'promql' && (
                      <MenuItem
                        id="ghost"
                        onAction={() => {
                          setGhost((on) => !on);
                        }}
                      >
                        {t(ghost ? 'panel.menu.ghostOff' : 'panel.menu.ghostOn')}
                      </MenuItem>
                    )}
                    {categoryLang !== null && (
                      <MenuItem
                        id="anomaly"
                        onAction={() => {
                          setAnomaly((on) => !on);
                        }}
                      >
                        {t(anomaly ? 'panel.menu.anomalyOff' : 'panel.menu.anomalyOn')}
                      </MenuItem>
                    )}
                    {/* No time axis (T21-015): what a histogram receives and draws nothing for. */}
                    {isHistogram && (
                      <MenuItem id="na-crosshair" isDisabled>
                        {t('hist.na.crosshair')}
                      </MenuItem>
                    )}
                    {isHistogram && ghost && (
                      <MenuItem id="na-ghost" isDisabled>
                        {t('hist.na.ghost')}
                      </MenuItem>
                    )}
                    {isHistogram && anomaly && (
                      <MenuItem id="na-anomaly" isDisabled>
                        {t('hist.na.anomaly')}
                      </MenuItem>
                    )}
                  </Menu>
                </Popover>
              </MenuTrigger>
            </RouterProvider>
            <PanelLayoutTool title={title} readOnly={readOnly} onKeyDown={onLayoutKey} />
          </div>
          {shownMenu}
        </div>
        <StatNote store={statNote} title={title} />
        <PanelAbout description={panel.description} title={title} />
      </PanelHeader>
      <div ref={bodyRef} className={cx(styles['body'])} aria-busy={shimmer ? true : undefined}>
        {shimmer && <div className={cx(styles['shimmer'])} data-shimmer="" aria-hidden="true" />}
        <StatNoteContext.Provider value={statNote}>
          <BarsNoteContext.Provider value={barsNote}>
            <View3dSlotContext.Provider value={view3dSlot}>
              <PanelBody
                title={title}
                view={view}
                sizeMemo={frameSize}
                onNarrow={
                  view.kind === 'category' || view.kind === 'bargauge' || view.kind === 'pie'
                    ? onCategoryNarrow
                    : onNarrow
                }
                streamHidden={full}
                inspect={inspect}
                selectPanelId={panel.id}
                category={bodyCategory}
                geo={geo}
                table={tableBody}
                {...(expanded === null ? {} : { query: expanded })}
                thresholdPanel={panel}
                alerts={chartAlerts}
              />
            </View3dSlotContext.Provider>
          </BarsNoteContext.Provider>
        </StatNoteContext.Provider>
      </div>
      <PanelFullScreen
        isOpen={full}
        title={title}
        view={view}
        onNarrow={
          view.kind === 'category' || view.kind === 'bargauge' || view.kind === 'pie'
            ? onCategoryNarrow
            : onNarrow
        }
        category={fullCategory}
        geo={geo}
        table={{ ...tableBody, inspectorSource: false }}
        alerts={fullAlerts}
        over={
          fullList.isOpen && (
            <PanelAlertsList
              panelId={panel.id}
              title={title}
              rules={alertRules}
              isOpen
              onOpenChange={fullList.onOpenChange}
              triggerRef={fullList.opener}
              focusRule={fullList.focusRule}
            />
          )
        }
        note={
          <>
            {shownMenu}
            <PanelAbout description={panel.description} title={title} />
            <PanelWideNote all={wide} />
            {ageNote(panel, view, run)}
          </>
        }
        origin={() => panelCard(document, panel.id)}
        onClose={() => {
          setFull(false);
        }}
      />
      <PanelAlertMount
        panel={panel}
        tenant={tenant}
        run={run}
        body={() => (
          <div className={cx(styles['fullBody'])}>
            <PanelBody
              title={title}
              view={whole}
              sizeMemo={alertSize}
              onNarrow={onNarrow}
              category={fullCategory}
              geo={geo}
              table={alertTable}
            />
          </div>
        )}
      />
    </section>
  );
});

/** Memoised: the render that only starts to follow an edit leaves it alone (#864). */
const DataPanel = memo(DataPanelFrame);

/**
 * Which settings of a source panel are read, for each kind of panel (#888; the leading rule). A setting that is in the
 * file, says something, and is neither read for this kind nor known here gets a note: `look` when it is known to
 * change only how things are drawn, else `values`, since nobody knows what it does to a number. So a rule that
 * forgets a setting makes a panel approximated, never exact.
 *
 * `read` means that `options.ts`, `fieldConfig.ts`, `panels.ts` or `tables.ts` carries the setting over or says what
 * is lost of it, for that kind; `settings.test.ts` changes each one and looks for the change.
 */
import type { DataVisKind } from '../api/types';
import { graphSort } from './legacy';
import { isRec, line, list, number, own, rec, type Rec } from './json';

/** Paths from the panel; a path stands for all that is under it. `o.` options, `d.` field defaults, `c.` their custom. */
export interface Catalogue {
  readonly read: readonly string[];
  /** Drawn otherwise or not at all; no number, state or series is another one. */
  readonly look: readonly string[];
  /** Without any effect in the source on this kind. */
  readonly inert: readonly string[];
}

const words = (s: string): string[] => s.trim().split(/\s+/);

const FIELD: Catalogue = {
  read: words(
    'd.unit d.decimals d.noValue d.mappings d.displayName d.color.mode d.color.fixedColor d.links',
  ),
  look: words('d.color.seriesBy d.displayNameFromDS d.description d.actions'),
  // The thresholds of every file are there; where a kind colours by them, `panels.ts` reads or notes them.
  inert: words('d.thresholds d.unitScale d.path d.writeable d.custom.align'),
};
const REDUCE = words('o.reduceOptions.calcs o.reduceOptions.fields o.reduceOptions.values');
const OLD_REDUCE = words(
  'o.fieldOptions.calcs o.fieldOptions.values o.fieldOptions.defaults o.fieldOptions.overrides o.fieldOptions.thresholds o.fieldOptions.mappings',
);
const LEGEND = words(
  'o.legend.showLegend o.legend.isVisible o.legend.displayMode o.legend.placement o.legend.calcs o.legend.asTable',
);
const TOOLTIP = words(
  'o.tooltip.mode o.tooltip.sort o.tooltip.hideZeros o.tooltip.maxWidth o.tooltip.maxHeight',
);
const HIDE = words('c.hideFrom.legend c.hideFrom.tooltip');
const AXIS = words(
  'c.axisLabel c.axisPlacement c.axisSoftMin c.axisSoftMax c.axisCenteredZero c.axisWidth c.axisColorMode c.axisGridShow c.axisBorderShow c.scaleDistribution',
);
const SIZES = words('o.text o.sizing o.minVizWidth o.minVizHeight o.maxVizHeight');

const KINDS: Readonly<Partial<Record<DataVisKind, Catalogue>>> = {
  line: {
    read: [
      ...LEGEND,
      ...words('o.legend.sortBy o.legend.sortDesc'),
      ...words('o.tooltip.mode o.tooltip.sort o.dataLinks d.min d.max'),
      ...words(
        'c.drawStyle c.lineWidth c.fillOpacity c.gradientMode c.lineStyle c.lineInterpolation',
      ),
      ...words('c.spanNulls c.zeroNulls c.insertNulls c.showPoints c.pointSize c.barWidthFactor'),
      ...words('c.barAlignment c.stacking c.transform c.axisLabel c.axisPlacement c.axisSoftMin'),
      ...words(
        'c.axisSoftMax c.axisCenteredZero c.scaleDistribution c.thresholdsStyle c.hideFrom.viz',
      ),
      // Of an old graph: `legacy.ts` sets them.
      ...words('c.axisDecimals c.axisDecimalsRight'),
    ],
    look: [
      ...words('o.legend.width o.legend.hideZeros o.legend.limit'),
      ...words(
        'o.tooltip.hideZeros o.tooltip.maxWidth o.tooltip.maxHeight o.orientation o.timezone',
      ),
      ...words('o.annotations o.alertThreshold c.barMaxWidth c.axisWidth c.axisColorMode'),
      ...words(
        'c.axisGridShow c.axisBorderShow c.fillBelowTo c.fillColor c.lineColor c.pointColor',
      ),
      ...words('c.pointSymbol c.showValues'),
      ...HIDE,
    ],
    inert: [],
  },
  stat: {
    read: [
      ...REDUCE,
      ...OLD_REDUCE,
      ...words('o.single o.colorMode o.graphMode o.textMode o.showPercentChange o.orientation'),
      ...words('d.min d.max'),
    ],
    look: [
      ...words('o.justifyMode o.wideLayout o.percentChangeColorMode o.legend o.tooltip'),
      ...SIZES,
    ],
    inert: ['c'],
  },
  gauge: {
    read: [...REDUCE, ...OLD_REDUCE, ...words('o.single o.showThresholdMarkers d.min d.max')],
    look: [
      ...words(
        'o.orientation o.showThresholdLabels o.legend o.tooltip o.shape o.sparkline o.effects',
      ),
      ...words(
        'o.barWidthFactor o.barShape o.endpointMarker o.segmentCount o.segmentSpacing o.neutral',
      ),
      ...words('o.textMode o.glow o.gradient'),
      ...SIZES,
    ],
    inert: ['c'],
  },
  bargauge: {
    read: [
      ...REDUCE,
      ...OLD_REDUCE,
      ...words('o.displayMode o.orientation o.showUnfilled d.min d.max'),
    ],
    look: [...words('o.valueMode o.namePlacement o.legend o.tooltip'), ...SIZES],
    inert: ['c'],
  },
  barchart: {
    read: [
      ...LEGEND,
      ...REDUCE,
      ...words('o.xField o.orientation o.stacking o.showValue d.min d.max c.hideFrom.viz'),
    ],
    look: [
      ...words(
        'o.xTickLabelRotation o.xTickLabelMaxLength o.xTickLabelSpacing o.barWidth o.groupWidth',
      ),
      ...words(
        'o.barRadius o.fullHighlight o.colorByField o.text o.legend.sortBy o.legend.sortDesc',
      ),
      ...words('o.legend.width c.fillOpacity c.lineWidth c.gradientMode'),
      ...AXIS,
      ...TOOLTIP,
      ...HIDE,
    ],
    // Of an old graph by series: `legacy.ts` sets it.
    inert: words('o.bySeries'),
  },
  histogram: {
    read: [
      ...LEGEND,
      ...words('o.bucketCount o.bucketSize o.bucketOffset o.combine c.hideFrom.viz'),
    ],
    look: [
      ...words(
        'o.legend.sortBy o.legend.sortDesc o.legend.width c.fillOpacity c.lineWidth c.gradientMode',
      ),
      ...words('c.stacking d.min d.max o.showValue'),
      ...AXIS,
      ...TOOLTIP,
      ...HIDE,
    ],
    inert: [],
  },
  pie: {
    read: [...LEGEND, ...REDUCE, ...words('o.pieType o.displayLabels o.sort c.hideFrom.viz')],
    look: [
      ...words('o.legend.values o.legend.sortBy o.legend.sortDesc o.legend.width o.text'),
      ...TOOLTIP,
      ...HIDE,
    ],
    inert: words('d.min d.max'),
  },
  logs: {
    read: words(
      'o.showTime o.showLabels o.showCommonLabels o.wrapLogMessage o.prettifyLogMessage o.dedupStrategy o.sortOrder',
    ),
    look: words(
      'o.enableLogDetails o.enableInfiniteScrolling o.syntaxHighlighting o.fontSize o.detailsMode o.noCardStyle o.showControls o.showLogContextToggle o.timestampResolution o.unwrappedColumns o.showLogAttributes',
    ),
    inert: words('c d.min d.max o.controlsStorageKey'),
  },
  heatmap: {
    read: words('o.calculate o.yAxis.unit c.hideFrom.viz'),
    look: [
      ...words('o.yAxis.decimals o.yAxis.min o.yAxis.max o.yAxis.reverse o.yAxis.axisLabel'),
      ...words(
        'o.yAxis.axisPlacement o.yAxis.axisWidth o.yAxis.log o.yAxis.show o.color o.cellGap',
      ),
      ...words('o.cellRadius o.cellValues o.showValue o.rowsFrame o.exemplars o.legend o.tooltip'),
      ...words('o.selectionMode o.annotations o.xAxis c.scaleDistribution'),
      ...HIDE,
    ],
    inert: words('d.min d.max'),
  },
  stateTimeline: {
    read: words('o.showValue o.rowHeight o.perPage d.thresholds c.hideFrom.viz'),
    look: [
      ...words(
        'o.alignValue o.mergeValues o.colWidth o.legend o.timezone c.fillOpacity c.lineWidth',
      ),
      ...words('c.axisPlacement c.axisLabel c.axisWidth d.min d.max'),
      ...TOOLTIP,
      ...HIDE,
    ],
    inert: [],
  },
  table: {
    read: words(
      'o.showHeader o.sortBy o.frameIndex o.footer.show o.footer.reducer c.cellOptions.type c.cellOptions.mode c.displayMode c.hideFrom.viz',
    ),
    look: [
      ...words('o.cellHeight o.showTypeIcons o.enablePagination o.frozenColumns o.maxRowHeight'),
      ...words(
        'o.disableKeyboardEvents c.minWidth c.filterable c.inspect c.wrapText c.wrapHeaderText',
      ),
      ...words(
        'c.footer c.tooltip c.align c.width c.cellOptions o.footer d.min d.max d.filterable',
      ),
      ...HIDE,
    ],
    inert: [],
  },
};

/** What the source takes for a setting that isn't in the file; any other value says something. */
const DEFAULTS: Readonly<Record<string, readonly unknown[]>> = {
  'd.nullValueMode': ['null', 'connected', 'ignored'],
  'd.color.seriesBy': ['last'],
  'o.legend.showLegend': [true],
  'o.legend.isVisible': [true],
  'o.legend.show': [true],
  'o.legend.displayMode': ['list'],
  'o.legend.placement': ['bottom'],
  'o.legend.hideZeros': [false],
  'o.tooltip.mode': ['single'],
  'o.tooltip.show': [true],
  'o.tooltip.showColorScale': [false],
  'o.annotations.multiLane': [false],
  'o.alertThreshold': [true],
  'o.wideLayout': [true],
  'o.percentChangeColorMode': ['standard'],
  'o.justifyMode': ['auto'],
  'o.showThresholdMarkers': [true],
  'o.showUnfilled': [true],
  'o.valueMode': ['color'],
  'o.effects.barGlow': [false],
  'o.shape': ['circle'],
  'gauge:o.minVizWidth': [75],
  'o.minVizWidth': [8],
  'gauge:o.minVizHeight': [75],
  'o.minVizHeight': [16],
  'o.maxVizHeight': [300],
  'o.xTickLabelRotation': [0],
  'o.xTickLabelMaxLength': [0],
  'o.xTickLabelSpacing': [0],
  'o.barWidth': [0.97],
  'o.groupWidth': [0.7],
  'o.barRadius': [0],
  'o.enableLogDetails': [true],
  'o.syntaxHighlighting': [true],
  'o.fontSize': ['default'],
  'o.showLogAttributes': [true],
  'o.yAxis.axisPlacement': ['left', 'auto'],
  'o.yAxis.show': [true],
  'o.yAxis.log': [1],
  'o.xAxis.show': [true],
  'o.color.mode': ['scheme'],
  'o.color.scheme': ['Oranges'],
  'o.color.scale': ['exponential'],
  'o.color.exponent': [0.5],
  'o.color.steps': [64],
  'o.color.fill': ['dark-orange'],
  'o.cellGap': [1],
  'o.cellRadius': [0],
  'o.showValue': ['auto', 'never'],
  'o.rowsFrame.layout': ['auto'],
  'o.rowsFrame.value': ['Value'],
  'o.filterValues.le': [1e-9],
  'o.selectionMode': ['x'],
  'o.alignValue': ['left', 'center'],
  'o.mergeValues': [true],
  'o.colWidth': [0.9],
  'o.cellHeight': ['sm'],
  'o.showHeader': [true],
  'o.showTypeIcons': [false],
  'o.frozenColumns.left': [0],
  'o.annotations.clustering': [-1],
  'c.axisColorMode': ['text'],
  'c.axisGridShow': [true],
  'c.scaleDistribution.type': ['linear'],
  'c.thresholdsStyle.mode': ['off'],
  'c.stacking.mode': ['none'],
  'c.stacking.group': ['A'],
  'c.barMaxWidth': [100],
  'c.fillOpacity': [80],
  'c.lineWidth': [0, 1],
  'c.pointSymbol': ['circle'],
  'c.minWidth': [150, 50],
  'c.showValues': [false],
  't.legend.show': [true],
  't.tooltip.value_type': ['individual'],
  't.tooltip.show': [true],
  't.showHeader': [true],
  't.xaxis.show': [true],
  't.xAxis.show': [true],
  't.yAxis.show': [true],
  't.yAxis.logBase': [1],
  't.scroll': [true],
  't.fontSize': ['100%', '80%'],
  't.prefixFontSize': ['50%'],
  't.postfixFontSize': ['50%'],
  't.valueFontSize': ['80%'],
  't.strokeWidth': [1, '1', ''],
  't.breakPoint': ['50%'],
  't.combine.label': ['Others'],
  't.color.mode': ['spectrum'],
  't.color.exponent': [0.5],
  't.color.colorScale': ['sqrt'],
  't.color.colorScheme': ['interpolateOranges'],
  't.highlightCards': [true],
  't.yBucketBound': ['auto'],
  't.filterNull': [false],
  // Where a kind has another default than the rest.
  'stateTimeline:c.fillOpacity': [70],
  'histogram:o.showValue': ['none'],
};
/** Settings that say nothing without another one. */
const ONLY_WITH: Readonly<Record<string, (raw: Rec) => boolean>> = {
  'c.scaleDistribution.log': (raw) => own2(raw, 'scaleDistribution', 'type') !== 'linear',
  'c.scaleDistribution.linearThreshold': (raw) =>
    own2(raw, 'scaleDistribution', 'type') === 'symlog',
  // A legend below the chart has the chart's width.
  'o.legend.width': (raw) => rec(raw, 'options', 'legend')['placement'] === 'right',
  'o.yAxis.log': (raw) => rec(raw, 'options')['calculate'] === true,
  'o.footer.fields': (raw) => rec(raw, 'options', 'footer')['show'] === true,
  'o.footer.countRows': (raw) => rec(raw, 'options', 'footer')['show'] === true,
};
const own2 = (raw: Rec, a: string, b: string): unknown =>
  rec(raw, 'fieldConfig', 'defaults', 'custom', a)[b] ?? 'linear';

/** Generic ways to say nothing: absent, empty, off, automatic. */
const IDLE: readonly unknown[] = [null, undefined, false, '', 'auto', 'none', 'default'];

export interface Unread {
  readonly look: readonly string[];
  readonly values: readonly string[];
}

/** The most settings that a note names. */
const MAX_NAMED = 100;

interface Leaf {
  readonly path: string;
  readonly value: unknown;
}
/** The settings under `v`, each with its path; an array is one, but for the axes of an old graph. */
function leaves(v: unknown, path: string, out: Leaf[]): void {
  if (Array.isArray(v) && path === 't.yaxes') {
    v.slice(0, 2).forEach((x) => {
      leaves(x, 't.yaxes', out);
    });
  } else if (isRec(v)) for (const [k, x] of Object.entries(v)) leaves(x, `${path}.${k}`, out);
  else out.push({ path, value: v });
}

/** Whether `path` or a path above it is in `set`. */
function under(path: string, set: ReadonlySet<string>): boolean {
  for (let i = path.length; i > 0; i = path.lastIndexOf('.', i - 1)) {
    if (set.has(path.slice(0, i))) return true;
  }
  return false;
}

function idle({ path, value }: Leaf, raw: Rec, kind: string): boolean {
  const key = Object.hasOwn(DEFAULTS, `${kind}:${path}`) ? `${kind}:${path}` : path;
  const own = Object.hasOwn(DEFAULTS, key) ? DEFAULTS[key] : undefined;
  if (value === null || value === undefined || own?.includes(value) === true) return true;
  if (Object.hasOwn(ONLY_WITH, path) && ONLY_WITH[path]?.(raw) === false) return true;
  // Off, where the source has it on.
  if (own?.includes(true) === true && value === false) return false;
  return IDLE.includes(value) || (Array.isArray(value) && value.length === 0);
}

/** `legend.sortBy Max`: a setting and what it says, for a note. */
function named({ path, value }: Leaf): string {
  const name = path.slice(2);
  if (value === true) return name;
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  return `${name} ${line(s, 60)}`;
}

function sorted(
  found: readonly Leaf[],
  raw: Rec,
  c: Catalogue,
  kind: string,
  other: 'look' | 'values',
): Unread {
  const known = new Set([...c.read, ...c.inert]);
  const drawn = new Set(c.look);
  const left = found.filter((x) => !under(x.path, known) && !idle(x, raw, kind));
  const is = (x: Leaf): 'look' | 'values' => (under(x.path, drawn) ? 'look' : other);
  const names = (as: string): string[] =>
    left
      .filter((x) => is(x) === as)
      .slice(0, MAX_NAMED)
      .map(named);
  return { look: names('look'), values: names('values') };
}

export function catalogueOf(kind: DataVisKind): Catalogue {
  const own = KINDS[kind] ?? { read: [], look: [], inert: [] };
  return {
    read: [...FIELD.read, ...own.read],
    look: [...FIELD.look, ...own.look],
    inert: [...FIELD.inert, ...own.inert],
  };
}

/** The settings of a panel in the current form that `kind` neither reads nor may leave without a word. */
export function unread(raw: Rec, kind: DataVisKind): Unread {
  const { custom, ...defaults } = rec(raw, 'fieldConfig', 'defaults');
  const found: Leaf[] = [];
  leaves(rec(raw, 'options'), 'o', found);
  leaves(defaults, 'd', found);
  leaves(isRec(custom) ? custom : {}, 'c', found);
  return sorted(found, raw, catalogueOf(kind), kind, 'values');
}

/** Members that a panel of any kind has, and what editors and old releases left in files. */
const GENERAL = words(
  't.id t.title t.type t.gridPos t.datasource t.targets t.options t.fieldConfig t.pluginVersion t.transparent t.interval t.maxDataPoints t.description t.links t.transformations t.repeat t.repeatDirection t.repeatIteration t.repeatPanelId t.repeatByRow t.maxPerRow t.scopedVars t.timeFrom t.timeShift t.hideTimeOverride t.cacheTimeout t.queryCachingTTL t.alert t.libraryPanel t.span t.minSpan t.height t.editable t.error t.isNew t.renderer t.panels t.collapsed t.hiddenSeries t.annotate t.$$hashKey t.dashLength t.spaceLength t.cacheTimeout t.zerofill t.spyable t.resolution t.interactive t.stripKey t.heatmap t.xBucketNumber t.mappingTypes t.tableColumnOptions t.decimalsAuto t.collapse t.showTitle t.titleSize t.show t.y-axis t.x-axis t.scale t.intervalFactor',
);
/** The oldest kinds had their settings beside `type`. What isn't listed only draws otherwise. */
export const OLD: Readonly<Record<string, Catalogue>> = {
  graph: {
    read: words(
      't.aliasColors t.bars t.lines t.linewidth t.fill t.fillGradient t.points t.pointradius t.stack t.percentage t.steppedLine t.nullPointMode t.legend.show t.legend.values t.legend.current t.legend.avg t.legend.min t.legend.max t.legend.total t.legend.alignAsTable t.legend.rightSide t.decimals t.yaxes.format t.yaxes.min t.yaxes.max t.yaxes.label t.yaxes.show t.yaxes.logBase t.yaxes.decimals t.y_formats t.xaxis.mode t.xaxis.values t.xaxis.buckets t.tooltip.shared t.tooltip.sort t.thresholds t.timeRegions t.seriesOverrides t.dashes',
    ),
    look: words(
      't.legend.hideEmpty t.legend.hideZero t.legend.sort t.legend.sortDesc t.legend.sideWidth t.tooltip.value_type t.xaxis.show t.xaxis.name t.xaxis.min t.xaxis.max t.yaxis t.grid',
    ),
    inert: words('t.yaxes.$$hashKey t.colors t.tooltip.msResolution'),
  },
  singlestat: {
    read: words(
      't.colorBackground t.colorValue t.colors t.thresholds t.format t.prefix t.postfix t.valueName t.tableColumn t.gauge.show t.gauge.minValue t.gauge.maxValue t.gauge.thresholdMarkers t.decimals t.nullText t.mappingType t.valueMaps t.rangeMaps t.sparkline.show t.nullPointMode',
    ),
    look: words(
      't.gauge.thresholdLabels t.sparkline.full t.sparkline.fillColor t.sparkline.lineColor t.sparkline.ymin t.sparkline.ymax t.prefixFontSize t.valueFontSize t.postfixFontSize t.colorPrefix t.colorPostfix t.adjustableTextSize',
    ),
    // Of a panel that once was a graph.
    inert: words(
      't.aliasColors t.bars t.lines t.linewidth t.fill t.fillGradient t.points t.pointradius t.stack t.percentage t.steppedLine t.legend t.yaxes t.xaxis t.yaxis t.tooltip t.timeRegions t.seriesOverrides t.dashes t.grid',
    ),
  },
  pie: {
    read: words(
      't.pieType t.legendType t.legend.show t.valueName t.format t.combine.threshold t.nullPointMode',
    ),
    look: words(
      't.aliasColors t.legend.percentage t.legend.percentageDecimals t.legend.values t.legend.header t.legend.side t.legend.sort t.legend.sortDesc t.legend.sideWidth t.combine.label t.fontSize t.strokeWidth t.breakPoint t.decimals',
    ),
    inert: [],
  },
  heatmap: {
    read: words('t.dataFormat t.yAxis.format'),
    look: words(
      't.yAxis.decimals t.yAxis.min t.yAxis.max t.yAxis.show t.yAxis.logBase t.yAxis.splitFactor t.xAxis t.color t.cards t.legend t.tooltip t.tooltipDecimals t.reverseYBuckets t.hideZeroBuckets t.highlightCards t.yBucketBound t.yBucketNumber t.yBucketSize t.xBucketSize',
    ),
    inert: [],
  },
  table: {
    read: words('t.columns t.transform t.styles t.showHeader t.sort'),
    look: words('t.fontSize t.pageSize t.scroll t.filterNull t.hideHeader'),
    inert: [],
  },
};
const sortLost = (raw: Rec): boolean =>
  graphSort(raw) === null && rec(raw, 'legend')['show'] !== false;
/** The channels of a colour with nothing between them but spaces. */
const channels = (v: unknown): string =>
  typeof v === 'string' ? (v.match(/[\d.]+/g) ?? []).join(' ') : '';
/** What only another setting turns on, and what every file of its kind says. */
const OLD_ONLY_WITH: Readonly<Record<string, (raw: Rec) => boolean>> = {
  't.sparkline': (raw) => rec(raw, 'sparkline')['show'] === true,
  't.sparkline.fillColor': (raw) =>
    channels(rec(raw, 'sparkline')['fillColor']) !== '31 118 189 0.18',
  't.sparkline.lineColor': (raw) => channels(rec(raw, 'sparkline')['lineColor']) !== '31 120 193',
  't.gauge': (raw) => rec(raw, 'gauge')['show'] === true,
  't.combine.label': (raw) => (number(raw, 'combine', 'threshold') ?? 0) > 0,
  't.pointradius': (raw) => raw['points'] === true,
  't.legend.sideWidth': (raw) =>
    raw['type'] !== 'graph' ||
    (rec(raw, 'legend')['rightSide'] === true && rec(raw, 'legend')['show'] !== false),
  // Carried over, or of a legend that isn't there; a direction alone says nothing.
  't.legend.sort': (raw) => raw['type'] !== 'graph' || sortLost(raw),
  't.legend.sortDesc': (raw) =>
    raw['type'] !== 'graph' || (sortLost(raw) && Boolean(rec(raw, 'legend')['sort'])),
  // Running sums are those of a stack.
  't.tooltip.value_type': (raw) =>
    raw['stack'] === true || list(raw, 'seriesOverrides').some((o) => Boolean(own(o, 'stack'))),
};

/** The same of the settings beside `type` of an old kind (a member of `OLD`). */
export function unreadOld(raw: Rec, old: string): readonly string[] {
  const c = Object.hasOwn(OLD, old) ? OLD[old] : undefined;
  if (c === undefined) return [];
  const found: Leaf[] = [];
  leaves(raw, 't', found);
  const off = Object.keys(OLD_ONLY_WITH).filter((k) => OLD_ONLY_WITH[k]?.(raw) === false);
  return sorted(found, raw, { ...c, inert: [...c.inert, ...GENERAL, ...off] }, old, 'look').look;
}

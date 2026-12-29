/**
 * No setting is lost without a word (#888, the leading rule): for each kind of panel, every setting that `settings.ts`
 * lists is changed, and the board or the report is another one then. And in the fixtures, every member of every panel.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DataVisKind } from '../api/types';
import { convertBoard, type Answers } from './convert';
import { isRec } from './json';
import { readSource } from './read';
import { catalogueOf, OLD } from './settings';

type Json = Record<string, unknown>;

async function convert(source: unknown, answers: Answers = new Map()): Promise<string> {
  const r = await readSource(JSON.stringify(source));
  if (!r.ok) throw new Error(r.code);
  return JSON.stringify(convertBoard(r.board, answers));
}

const TYPES: Partial<Record<DataVisKind, string>> = {
  line: 'timeseries',
  stat: 'stat',
  gauge: 'gauge',
  bargauge: 'bargauge',
  barchart: 'barchart',
  histogram: 'histogram',
  pie: 'piechart',
  table: 'table',
  logs: 'logs',
  heatmap: 'heatmap',
  stateTimeline: 'state-timeline',
};
const TARGETS: Record<string, Json[]> = {
  logs: [{ refId: 'A', expr: '{a="b"}', datasource: { type: 'loki' } }],
  heatmap: [{ refId: 'A', expr: 'sum by (le) (rate(x_bucket[5m]))', format: 'heatmap' }],
  table: [{ refId: 'A', expr: 'sum by (a) (x)', format: 'table', instant: true }],
  barchart: [{ refId: 'A', expr: 'sum by (a) (x)', format: 'table', instant: true }],
};
const STEPS = (color: string): Json => ({
  mode: 'absolute',
  steps: [
    { color: 'green', value: null },
    { color, value: 5 },
  ],
});
const MAPPING = [{ type: 'value', options: { 1: { text: 'Up' } } }];

/** Two values of a setting, and what else must be set for it to say something. */
type Sample = readonly [unknown, unknown, Json?];
const SORTED: Json = { 'o.legend.displayMode': 'table', 'o.legend.calcs': ['max', 'min'] };
const SAMPLES: Record<string, Sample> = {
  'd.unit': ['s', 'bytes'],
  'd.decimals': [1, 3],
  'd.noValue': ['a', 'b'],
  'd.mappings': [[], MAPPING],
  'd.displayName': ['a', 'b'],
  'd.color.mode': ['continuous-a', 'continuous-b'],
  'd.color.fixedColor': ['red', 'blue', { 'd.color.mode': 'fixed' }],
  'd.links': [[], [{ title: 'l', url: '/x' }]],
  'd.color.seriesBy': ['min', 'max'],
  'd.displayNameFromDS': ['a', 'b'],
  'd.description': ['a', 'b'],
  'd.actions': [[], [{ title: 'a' }]],
  'd.min': [1, 2],
  'd.max': [10, 20],
  'd.filterable': [false, true],
  'd.thresholds': [
    STEPS('red'),
    { mode: 'absolute', steps: [{ color: 'green', value: null }] },
    { 'd.mappings': MAPPING },
  ],
  'o.reduceOptions.calcs': [['min'], ['max']],
  'o.reduceOptions.fields': ['', 'b'],
  'o.reduceOptions.values': [false, true],
  'o.fieldOptions.calcs': [['min'], ['max']],
  'o.fieldOptions.values': [false, true],
  'o.fieldOptions.defaults': [{ unit: 's' }, { unit: 'bytes' }],
  'o.fieldOptions.overrides': [
    [],
    [{ matcher: { id: 'byName', options: 'a' }, properties: [{ id: 'unit', value: 's' }] }],
  ],
  'o.fieldOptions.thresholds': [STEPS('red')['steps'], STEPS('orange')['steps']],
  'o.fieldOptions.mappings': [[], [{ type: 1, value: '1', text: 'Up' }]],
  'o.legend.showLegend': [true, false],
  'o.legend.isVisible': [true, false],
  'o.legend.displayMode': ['list', 'table'],
  // Without values it is the list of the names in both.
  'line:o.legend.displayMode': ['list', 'table', { 'o.legend.calcs': ['max'] }],
  'o.legend.placement': ['right', 'bottom'],
  'o.legend.calcs': [[], ['last'], { 'o.legend.displayMode': 'list' }],
  'o.legend.asTable': [false, true],
  'line:o.legend.asTable': [false, true, { 'o.legend.calcs': ['max'] }],
  'o.legend.sortBy': ['a', 'b'],
  'line:o.legend.sortBy': ['Max', 'Name', SORTED],
  'line:o.legend.sortDesc': [false, true, { ...SORTED, 'o.legend.sortBy': 'Max' }],
  'o.legend.sortDesc': [false, true],
  'o.legend.width': [1, 2, { 'o.legend.placement': 'right' }],
  'o.legend.hideZeros': [false, true],
  'o.legend.limit': [1, 2],
  'o.legend.values': [['value'], ['percent']],
  'o.legend': [{ showLegend: true }, { showLegend: false }],
  'o.tooltip': [{ mode: 'single' }, { mode: 'multi' }],
  'o.tooltip.mode': ['single', 'multi'],
  'o.tooltip.sort': ['asc', 'desc'],
  'o.tooltip.hideZeros': [false, true],
  'o.tooltip.maxWidth': [1, 2],
  'o.tooltip.maxHeight': [1, 2],
  'o.dataLinks': [[], [{ title: 'l', url: '/x' }]],
  'o.orientation': ['horizontal', 'vertical'],
  'o.timezone': [['utc'], ['browser']],
  'o.annotations': [{ multiLane: false }, { multiLane: true }],
  'o.alertThreshold': [true, false],
  'o.single': [false, true],
  'o.bySeries': [false, true],
  'o.colorMode': ['value', 'background'],
  'o.graphMode': ['none', 'area'],
  'o.textMode': ['name', 'value_and_name'],
  'o.showPercentChange': [false, true],
  'o.justifyMode': ['auto', 'center'],
  'o.wideLayout': [true, false],
  'o.percentChangeColorMode': ['standard', 'inverted'],
  'o.text': [{ titleSize: 1 }, { titleSize: 2 }],
  'o.sizing': ['auto', 'manual'],
  'o.minVizWidth': [1, 2],
  'o.minVizHeight': [1, 2],
  'o.maxVizHeight': [1, 2],
  'o.showThresholdMarkers': [true, false],
  'o.showThresholdLabels': [false, true],
  'o.shape': ['circle', 'gauge'],
  'o.sparkline': [false, true],
  'o.effects': [{ barGlow: false }, { barGlow: true }],
  'o.barWidthFactor': [1, 2],
  'o.barShape': ['flat', 'rounded'],
  'o.endpointMarker': ['point', 'glow'],
  'o.segmentCount': [1, 2],
  'o.segmentSpacing': [1, 2],
  'o.neutral': [1, 2],
  'o.glow': ['a', 'b'],
  'o.gradient': ['a', 'b'],
  'o.displayMode': ['basic', 'lcd'],
  'o.showUnfilled': [true, false],
  'o.valueMode': ['color', 'hidden'],
  'o.namePlacement': ['auto', 'left'],
  'o.xField': ['a', 'Time'],
  'o.stacking': ['none', 'normal'],
  'o.showValue': ['auto', 'never'],
  'histogram:o.showValue': ['auto', 'always'],
  'heatmap:o.showValue': ['never', 'always'],
  'o.xTickLabelRotation': [0, 45],
  'o.xTickLabelMaxLength': [0, 5],
  'o.xTickLabelSpacing': [0, 100],
  'o.barWidth': [0.5, 0.6],
  'o.groupWidth': [0.5, 0.6],
  'o.barRadius': [0, 0.5],
  'o.fullHighlight': [false, true],
  'o.colorByField': ['a', 'b'],
  'o.bucketCount': [10, 20],
  'o.bucketSize': [1, 2],
  'o.bucketOffset': [1, 2],
  'o.combine': [false, true],
  'o.pieType': ['pie', 'donut'],
  'o.displayLabels': [['name'], ['value']],
  'o.sort': ['asc', 'desc'],
  'o.showTime': [true, false],
  'o.showLabels': [false, true],
  'o.showCommonLabels': [false, true],
  'o.wrapLogMessage': [false, true],
  'o.prettifyLogMessage': [false, true],
  'o.dedupStrategy': ['exact', 'numbers'],
  'o.sortOrder': ['Ascending', 'Descending'],
  'o.enableLogDetails': [true, false],
  'o.enableInfiniteScrolling': [false, true],
  'o.syntaxHighlighting': [true, false],
  'o.fontSize': ['default', 'small'],
  'o.detailsMode': ['inline', 'sidebar'],
  'o.noCardStyle': [false, true],
  'o.showControls': [false, true],
  'o.showLogContextToggle': [false, true],
  'o.timestampResolution': ['ms', 'ns'],
  'o.unwrappedColumns': [false, true],
  'o.showLogAttributes': [true, false],
  'o.calculate': [false, true],
  'o.yAxis.unit': ['s', 'bytes'],
  'o.filterValues': [{ le: 1e-9 }, { le: 5 }],
  'o.yAxis.decimals': [1, 2],
  'o.yAxis.min': [1, 2],
  'o.yAxis.max': [1, 2],
  'o.yAxis.reverse': [false, true],
  'o.yAxis.axisLabel': ['a', 'b'],
  'o.yAxis.axisPlacement': ['left', 'right'],
  'o.yAxis.axisWidth': [1, 2],
  'o.yAxis.log': [2, 10, { 'o.calculate': true }],
  'o.yAxis.show': [true, false],
  'o.color': [{ scheme: 'Oranges' }, { scheme: 'Blues' }],
  'o.cellGap': [1, 2],
  'o.cellRadius': [0, 1],
  'o.cellValues': [{ unit: 's' }, { unit: 'bytes' }],
  'o.rowsFrame': [{ layout: 'auto' }, { layout: 'le' }],
  'o.exemplars': [{ color: 'a' }, { color: 'b' }],
  'o.selectionMode': ['x', 'xy'],
  'o.xAxis': [{ show: true }, { show: false }],
  'o.rowHeight': [0.6, 0.8],
  'o.perPage': [10, 20],
  'o.alignValue': ['left', 'right'],
  'o.mergeValues': [true, false],
  'o.colWidth': [0.5, 0.6],
  'o.showHeader': [true, false],
  'o.sortBy': [[], [{ displayName: 'Value' }]],
  'o.frameIndex': [0, 1],
  'o.footer': [
    { show: true, countRows: false },
    { show: true, countRows: true },
  ],
  'o.footer.show': [false, true, { 'o.footer.reducer': ['sum'] }],
  'o.footer.reducer': [['sum'], ['max'], { 'o.footer.show': true }],
  'c.cellOptions.type': ['auto', 'gauge'],
  'c.cellOptions.mode': ['basic', 'lcd', { 'c.cellOptions.type': 'gauge' }],
  'o.cellHeight': ['sm', 'lg'],
  'o.showTypeIcons': [false, true],
  'o.enablePagination': [false, true],
  'o.frozenColumns': [{ left: 0 }, { left: 1 }],
  'o.maxRowHeight': [1, 2],
  'o.disableKeyboardEvents': [false, true],
  'c.drawStyle': ['line', 'points'],
  'c.lineWidth': [3, 4],
  'c.fillOpacity': [10, 20],
  'c.gradientMode': ['opacity', 'scheme'],
  'c.lineStyle': [{ fill: 'solid' }, { fill: 'dash', dash: [5, 5] }],
  'c.lineInterpolation': ['linear', 'smooth'],
  'c.spanNulls': [false, true],
  'c.axisDecimals': [0, 2],
  'c.axisDecimalsRight': [0, 2],
  'c.zeroNulls': [false, true],
  'c.insertNulls': [false, 60000],
  'c.showPoints': ['never', 'always'],
  'c.pointSize': [3, 8, { 'c.showPoints': 'always' }],
  'c.barWidthFactor': [0.5, 0.9, { 'c.drawStyle': 'bars' }],
  'c.barAlignment': [0, 1, { 'c.drawStyle': 'bars' }],
  'c.stacking': [{ mode: 'none' }, { mode: 'normal' }],
  'c.transform': ['negative-Y', 'constant'],
  'c.axisLabel': ['a', 'b'],
  'c.axisPlacement': ['left', 'right'],
  'c.axisSoftMin': [1, 2],
  'c.axisSoftMax': [1, 2],
  'c.axisCenteredZero': [false, true],
  'c.scaleDistribution': [{ type: 'linear' }, { type: 'log', log: 2 }],
  'c.thresholdsStyle': [{ mode: 'off' }, { mode: 'line' }, { 'd.thresholds': STEPS('red') }],
  'c.hideFrom.viz': [false, true],
  'c.hideFrom.legend': [false, true],
  'c.hideFrom.tooltip': [false, true],
  'c.barMaxWidth': [1, 2],
  'c.axisWidth': [1, 2],
  'c.axisColorMode': ['text', 'series'],
  'c.axisGridShow': [true, false],
  'c.axisBorderShow': [false, true],
  'c.fillBelowTo': ['a', 'b'],
  'c.fillColor': ['a', 'b'],
  'c.lineColor': ['a', 'b'],
  'c.pointColor': ['a', 'b'],
  'c.pointSymbol': ['circle', 'square'],
  'c.showValues': [false, true],
  'c.cellOptions': [{ applyToRow: false }, { applyToRow: true }],
  'c.displayMode': ['auto', 'json-view'],
  'c.align': ['left', 'right'],
  'c.width': [100, 200],
  'c.minWidth': [100, 200],
  'c.filterable': [false, true],
  'c.inspect': [false, true],
  'c.wrapText': [false, true],
  'c.wrapHeaderText': [false, true],
  'c.footer': [{ reducers: ['sum'] }, { reducers: ['max'] }],
  'c.tooltip': [{ field: 'a' }, { field: 'b' }],
};

/** `holder` with the setting at `path` (`o.`, `d.`, `c.` or a member of the panel). */
function put(p: Json, path: string, value: unknown): void {
  const [section = '', ...keys] = path.split('.');
  const at =
    {
      o: ['options'],
      d: ['fieldConfig', 'defaults'],
      c: ['fieldConfig', 'defaults', 'custom'],
      t: [],
    }[section] ?? [];
  let holder = p;
  for (const k of [...at, ...keys.slice(0, -1)]) {
    const next = holder[k];
    const inner: Json = isRec(next) ? { ...next } : {};
    holder[k] = inner;
    holder = inner;
  }
  const last = keys[keys.length - 1] ?? '';
  if (value === undefined) Reflect.deleteProperty(holder, last);
  else holder[last] = value;
}
const board = (p: Json): Json => ({ title: 'T', schemaVersion: 39, panels: [p] });
const base = (type: string, targets: Json[]): Json => ({
  id: 1,
  title: 'P',
  type,
  gridPos: { x: 0, y: 0, w: 12, h: 8 },
  datasource: { type: 'prometheus' },
  targets,
});
const PLAIN = [{ refId: 'A', expr: 'sum by (a) (x)' }];

describe('every setting that a kind reads or names', () => {
  const kinds = Object.entries(TYPES) as [DataVisKind, string][];
  it.each(kinds)('%s', async (kind, type) => {
    const c = catalogueOf(kind);
    for (const path of [...c.read, ...c.look]) {
      const sample = SAMPLES[`${kind}:${path}`] ?? SAMPLES[path];
      if (sample === undefined) throw new Error(`no sample for ${path}`);
      const [a, b, more = {}] = sample;
      const out = await Promise.all(
        [a, b, undefined].map((v) => {
          const p = base(type, TARGETS[kind] ?? PLAIN);
          for (const [k, x] of Object.entries(more)) put(p, k, x);
          put(p, path, v);
          return convert(board(p));
        }),
      );
      expect(out[0], `${kind} ${path}: another value`).not.toBe(out[1]);
      expect(new Set(out).size, `${kind} ${path}: absent`).toBeGreaterThan(1);
    }
  });

  it('one that nobody knows is named, and may change a number', async () => {
    for (const [kind, type] of kinds) {
      for (const path of [
        'o.fresh.setting',
        'd.fresh',
        ...(['stat', 'gauge', 'bargauge', 'logs'].includes(kind) ? [] : ['c.fresh']),
      ]) {
        const p = base(type, TARGETS[kind] ?? PLAIN);
        put(p, path, 3);
        const out = await convert(board(p));
        expect(out, `${kind} ${path}`).toContain('"settingValues"');
        expect(out, `${kind} ${path}`).toContain('fresh');
      }
    }
  });
});

const OLD_SAMPLES: Record<string, Sample> = {
  't.aliasColors': [{}, { a: 'red' }],
  't.bars': [false, true, { 't.lines': false }],
  't.lines': [true, false, { 't.points': true }],
  't.linewidth': [2, 3],
  't.fill': [2, 3],
  't.fillGradient': [0, 3],
  't.points': [false, true],
  't.pointradius': [2, 5, { 't.points': true }],
  't.stack': [false, true],
  't.percentage': [false, true, { 't.stack': true }],
  't.steppedLine': [false, true],
  't.nullPointMode': ['null', 'null as zero'],
  't.legend.show': [true, false],
  't.legend.values': [false, true, { 't.legend.current': true }],
  't.legend.current': [false, true, { 't.legend.values': true }],
  't.legend.avg': [false, true, { 't.legend.values': true }],
  't.legend.min': [false, true, { 't.legend.values': true }],
  't.legend.max': [false, true, { 't.legend.values': true }],
  't.legend.total': [false, true, { 't.legend.values': true }],
  't.legend.alignAsTable': [false, true, { 't.legend.values': true, 't.legend.current': true }],
  't.legend.rightSide': [false, true],
  't.legend.hideEmpty': [false, true],
  't.legend.hideZero': [false, true],
  't.legend.sort': ['a', 'b'],
  't.legend.sortDesc': [
    false,
    true,
    {
      't.legend.alignAsTable': true,
      't.legend.values': true,
      't.legend.avg': true,
      't.legend.sort': 'avg',
    },
  ],
  't.legend.sideWidth': [1, 2, { 't.legend.rightSide': true }],
  'pie:t.legend.sideWidth': [1, 2],
  't.legend.percentage': [false, true],
  't.legend.percentageDecimals': [1, 2],
  't.legend.header': ['a', 'b'],
  't.legend.side': ['a', 'b'],
  't.decimals': [1, 2],
  't.yaxes.format': ['s', 'bytes'],
  't.yaxes.min': [1, 2],
  't.yaxes.max': [1, 2],
  't.yaxes.label': ['a', 'b'],
  't.yaxes.show': [true, false],
  't.yaxes.logBase': [1, 10],
  't.yaxes.decimals': [1, 2],
  't.y_formats': [['s'], ['bytes']],
  't.xaxis.mode': ['time', 'series'],
  't.xaxis.values': [['current'], ['max'], { 't.xaxis.mode': 'series' }],
  't.xaxis.buckets': [10, 20, { 't.xaxis.mode': 'histogram' }],
  't.xaxis.show': [true, false],
  't.xaxis.name': ['a', 'b'],
  't.xaxis.min': [1, 2],
  't.xaxis.max': [1, 2],
  't.tooltip.shared': [true, false],
  't.tooltip.sort': [1, 2],
  't.tooltip.value_type': ['individual', 'cumulative', { 't.stack': true }],
  't.thresholds': [[], [{ value: 5, op: 'gt', colorMode: 'critical' }]],
  'singlestat:t.thresholds': ['1,2', '3,4', { 't.colorValue': true }],
  't.timeRegions': [[], [{ from: 'a' }]],
  't.seriesOverrides': [[], [{ alias: 'a', yaxis: 2 }]],
  't.dashes': [false, true],
  't.yaxis': [{ align: false }, { align: true }],
  't.grid': [{ min: null }, { min: 1 }],
  't.colorBackground': [false, true],
  't.colorValue': [false, true],
  't.colors': [
    ['green', 'orange', 'red'],
    ['red', 'orange', 'green'],
    { 't.colorValue': true, 't.thresholds': '1,2' },
  ],
  't.format': ['s', 'bytes'],
  't.prefix': ['', 'a'],
  't.postfix': ['a', 'b'],
  't.valueName': ['current', 'max'],
  't.tableColumn': ['', 'b'],
  't.gauge.show': [false, true],
  't.gauge.minValue': [1, 2, { 't.gauge.show': true }],
  't.gauge.maxValue': [10, 20, { 't.gauge.show': true }],
  't.gauge.thresholdMarkers': [true, false, { 't.gauge.show': true }],
  't.gauge.thresholdLabels': [false, true, { 't.gauge.show': true }],
  't.nullText': ['a', 'b'],
  't.mappingType': [1, 2, { 't.valueMaps': [{ value: '1', text: 'Up' }] }],
  't.valueMaps': [[], [{ value: '1', text: 'Up' }]],
  't.rangeMaps': [[], [{ from: '1', to: '2', text: 'Up' }], { 't.mappingType': 2 }],
  't.sparkline.show': [false, true],
  't.sparkline.full': [false, true, { 't.sparkline.show': true }],
  't.sparkline.fillColor': ['a', 'b', { 't.sparkline.show': true }],
  't.sparkline.lineColor': ['a', 'b', { 't.sparkline.show': true }],
  't.sparkline.ymin': [1, 2, { 't.sparkline.show': true }],
  't.sparkline.ymax': [1, 2, { 't.sparkline.show': true }],
  't.prefixFontSize': ['50%', '80%'],
  't.valueFontSize': ['80%', '50%'],
  't.postfixFontSize': ['50%', '80%'],
  't.colorPrefix': [false, true],
  't.colorPostfix': [false, true],
  't.adjustableTextSize': [false, true],
  't.pieType': ['pie', 'donut'],
  't.legendType': ['Under graph', 'On graph'],
  't.combine.threshold': [0, 0.1],
  't.combine.label': ['Others', 'Rest', { 't.combine.threshold': 0.1 }],
  't.fontSize': ['80%', '50%'],
  't.strokeWidth': [1, 2],
  't.breakPoint': ['50%', '25%'],
  't.dataFormat': ['tsbuckets', 'timeseries'],
  't.yAxis.format': ['s', 'bytes'],
  't.yAxis.decimals': [1, 2],
  't.yAxis.min': [1, 2],
  't.yAxis.max': [1, 2],
  't.yAxis.show': [true, false],
  't.yAxis.logBase': [1, 2],
  't.yAxis.splitFactor': [1, 2],
  't.xAxis': [{ show: true }, { show: false }],
  't.color': [{ mode: 'spectrum' }, { mode: 'opacity' }],
  't.cards': [{ cardPadding: 1 }, { cardPadding: 2 }],
  't.legend': [{ show: true }, { show: false }],
  't.tooltip': [{ show: true }, { show: false }],
  't.tooltipDecimals': [1, 2],
  't.reverseYBuckets': [false, true],
  't.hideZeroBuckets': [false, true],
  't.highlightCards': [true, false],
  't.yBucketBound': ['auto', 'upper'],
  't.yBucketNumber': [1, 2],
  't.yBucketSize': [1, 2],
  't.xBucketSize': [1, 2],
  't.columns': [[], [{ text: 'Max', value: 'max' }], { 't.transform': 'timeseries_aggregations' }],
  't.transform': [
    'timeseries_to_rows',
    'timeseries_aggregations',
    { 't.columns': [{ text: 'Max', value: 'max' }] },
  ],
  't.styles': [[], [{ pattern: 'Value', type: 'number', unit: 's' }]],
  't.showHeader': [true, false],
  't.sort': [{ col: null }, { col: 1, desc: true }],
  't.pageSize': [10, 20],
  't.scroll': [true, false],
  't.filterNull': [false, true],
  't.hideHeader': [false, true],
};

it.each([
  ['graph', 'graph'],
  ['singlestat', 'singlestat'],
  ['pie', 'acme-piechart-panel'],
  ['heatmap', 'heatmap'],
  ['table', 'table-old'],
])('and of the oldest %s', async (old, type) => {
  const c = OLD[old];
  for (const path of [...(c?.read ?? []), ...(c?.look ?? [])]) {
    const sample = OLD_SAMPLES[`${old}:${path}`] ?? OLD_SAMPLES[path];
    if (sample === undefined) throw new Error(`no sample for ${path}`);
    const [a, b, more = {}] = sample;
    const out = await Promise.all(
      [a, b].map((v) => {
        const p = base(type, TARGETS[old === 'heatmap' ? 'heatmap' : ''] ?? PLAIN);
        if (old === 'heatmap') p['yAxis'] = { format: 'none' };
        for (const [k, x] of Object.entries(more)) put(p, k, x);
        if (path.startsWith('t.yaxes.')) p['yaxes'] = [{ [path.slice(8)]: v }, {}];
        else put(p, path, v);
        return convert(board(p));
      }),
    );
    expect(out[0], `${old} ${path}`).not.toBe(out[1]);
  }
});

describe('quiet settings', () => {
  const notes = async (type: string, more: Json, target: Json = {}): Promise<unknown> => {
    const p = { ...base(type, [{ ...PLAIN[0], ...target }]), ...more };
    const [b] = JSON.parse(await convert(board(p))) as {
      report: { panels: { verdict: string; notes: { code: string; level: string }[] }[] };
    }[];
    const r = b?.report.panels[0];
    return [r?.verdict, ...(r?.notes ?? []).map((n) => `${n.level} ${n.code}`)];
  };
  const LOOK = ['exact', 'look lineOption'];

  it.each<[string, string, Json]>([
    ['a width of a legend below', 'graph', { legend: { show: true, sideWidth: 200 } }],
    [
      'the same now',
      'timeseries',
      { options: { legend: { displayMode: 'list', placement: 'bottom', width: 200 } } },
    ],
    ['precision of the tooltip', 'graph', { tooltip: { msResolution: true, shared: true } }],
    ['running sums without a stack', 'graph', { tooltip: { value_type: 'cumulative' } }],
    [
      'the colours that every sparkline of the source has',
      'singlestat',
      {
        valueName: 'current',
        format: 'short',
        sparkline: {
          show: true,
          fillColor: 'rgba(31, 118, 189, 0.18)',
          lineColor: 'rgb(31, 120, 193)',
        },
      },
    ],
  ])('%s', async (_what, type, more) => {
    expect(await notes(type, more)).toEqual(['exact']);
  });

  it('where they say something they are named', async () => {
    const right = { show: true, rightSide: true, sideWidth: 200 };
    expect(await notes('graph', { legend: right })).toEqual(LOOK);
    const tooltip = { value_type: 'cumulative' };
    expect(await notes('graph', { stack: true, tooltip })).toEqual(LOOK);
    const own = [{ alias: 'a', stack: 'B' }];
    expect(await notes('graph', { seriesOverrides: own, tooltip })).toEqual(LOOK);
    const sparkline = { show: true, lineColor: 'rgb(255, 0, 0)' };
    expect(await notes('singlestat', { valueName: 'current', format: 'short', sparkline })).toEqual(
      LOOK,
    );
  });

  it('exemplars: told of a chart that would have them, no lost detail', async () => {
    const on = { exemplar: true };
    expect(await notes('timeseries', {}, on)).toEqual(['exact', 'info exemplars']);
    expect(await notes('timeseries', {}, { exemplar: false })).toEqual(['exact']);
    expect(await notes('piechart', {}, on)).toEqual(await notes('piechart', {}));
    expect(await notes('timeseries', {}, { ...on, instant: true })).not.toContain('info exemplars');
  });
});

const DIR = join(import.meta.dirname, '../../../api/fixtures/dashboard-import');
/**
 * Members of a panel that say nothing about what it shows; the members of the form itself; a lost override, which is
 * named by what it sets; the place of a mapping in its editor; and what is said by a note that is there already.
 */
const NOTHING =
  /\/(pluginVersion|editorMode|refId|format|matcher|uid|id|kind|group|version)(\/|$)|\/overrides\/\d+\/properties\/\d+\/value\/|\/mappings\/.*\/index$/;
const SAID = new Set([
  // HTML is not drawn, whatever the mode is.
  'kinds.json/panels/4/options/mode',
  // Its series have no buckets.
  'kinds.json/panels/7/options/calculate',
  // The name of the metric is reserved, or the panel is a saved copy.
  'kinds.json/panels/14/targets/0/instant',
  'old-rows.json/rows/1/panels/1/targets/0/expr',
  'repeats.json/panels/6/targets/0/expr',
  // `Time 1` and `kind 1` stand for the columns of all queries.
  'tables.json/panels/0/transformations/1/options/excludeByName/Time 2',
  'tables.json/panels/1/transformations/1/options/excludeByName/kind 2',
  'tables.json/panels/1/transformations/1/options/excludeByName/kind 3',
  // Thresholds that are left out, or are one colour for all.
  'stats.json/panels/3/fieldConfig/defaults/thresholds/mode',
  'stats.json/panels/4/fieldConfig/defaults/thresholds/mode',
  'mappings.json/panels/4/fieldConfig/defaults/thresholds/mode',
  'mappings.json/panels/5/fieldConfig/defaults/thresholds/mode',
  // A query runs over time unless it says otherwise.
  'tables.json/panels/5/targets/0/range',
]);
/** Other values, of which one at least says something else than a setting's own. */
const others = (v: unknown): unknown[] =>
  typeof v === 'number'
    ? [v + 7, v + 0.3, 0]
    : typeof v === 'boolean'
      ? [!v]
      : [
          'zz-other',
          'percentage',
          'max',
          'red',
          'hidden',
          'normal',
          'number',
          '7',
          'none',
          'background',
          'vertical',
          'inner',
          'loki',
        ];

it(
  'of the fixtures: any one member of a panel that goes or changes gives another board or report',
  { timeout: 200_000 },
  async () => {
    const silent: string[] = [];
    let tried = 0;
    for (const name of readdirSync(DIR)) {
      if (name === 'hostile.json') continue;
      const f = JSON.parse(readFileSync(join(DIR, name), 'utf8')) as {
        source: unknown;
        answers?: Record<string, readonly string[] | null>;
      };
      const answers: Answers = new Map(Object.entries(f.answers ?? {}));
      const whole = await convert(f.source, answers);
      const visit = async (v: unknown, path: string, inside: boolean): Promise<void> => {
        if (typeof v !== 'object' || v === null) return;
        const holder = v as Json;
        for (const [k, child] of Object.entries(holder)) {
          const at = `${path}/${k}`;
          const now =
            inside || /\/(panels|elements)\/.*\/(options|fieldConfig|targets|queries)$/.test(at);
          if (typeof child === 'object' && child !== null) {
            await visit(child, at, now);
            continue;
          }
          if (!now || NOTHING.test(at) || SAID.has(`${name}${at}`) || child === null) continue;
          tried += 1;
          let told = false;
          for (const x of [null, ...others(child)]) {
            holder[k] = x;
            told = (await convert(f.source, answers)) !== whole;
            if (told) break;
          }
          holder[k] = child;
          if (!told) silent.push(`${name}${at} ${JSON.stringify(child)}`);
        }
      };
      await visit(f.source, '', false);
    }
    expect(tried).toBeGreaterThan(300);
    expect(silent).toEqual([]);
  },
);

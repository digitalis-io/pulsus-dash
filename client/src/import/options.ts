/** A source panel's options as those of its kind here (#888 M3; VIZ-056, T27 §4.5, T22 §6.1). Pure. */
import type { PanelVis, VisOptions } from '../api/types';
import { HIST_BINS, OPTION_VALUES, STACK_GROUP } from '../boards/options';
import { FILTER_LABEL } from '../state/boardParams';
import type { MappedColour, ValueMapping } from '../engine/api';
import {
  importSpecialMapping,
  MAX_MAPPINGS,
  MAX_MAPPING_TEXT,
  SERIES_COLOURS,
} from '../vis/valueMappings';
import { clamp, flag, isRec, line, list, number, own, rec, text, type Rec } from './json';
import { note, type Note, type NoteCode } from './report';
import { reducerOf } from './tables';
import { colourState } from './thresholds';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
export type Options = Mutable<VisOptions>;

/** Collects the notes of one panel. */
export class Notes {
  readonly all: Note[] = [];
  readonly at: string;

  constructor(at: string) {
    this.at = at;
  }
  say(code: NoteCode, args?: Readonly<Record<string, string | number>>): void {
    this.all.push(note(code, this.at, args));
  }
}

const one = <T extends string>(set: readonly T[], v: unknown): T | undefined =>
  set.find((x) => x === v);

/** The legend: a list or a table, with the values that ours shows. */
export function legendOf(options: Rec, n: Notes): PanelVis['legend'] {
  const l = rec(options, 'legend');
  if (Object.keys(l).length === 0) return { mode: 'list', placement: 'bottom', value: 'none' };
  const mode = text(l, 'displayMode');
  if (own(l, 'showLegend') === false || mode === 'hidden') return { mode: 'hidden' };
  const calcs = list(l, 'calcs').filter((c): c is string => typeof c === 'string');
  const table = mode === 'table' || (mode === '' && flag(l, 'asTable'));
  const right = text(l, 'placement') === 'right';
  if (table) {
    const other = calcs.filter((c) => !['last', 'mean', 'max'].includes(reducerOf(c) ?? ''));
    if (other.length > 0) n.say('legendValues', { values: other.join(', ') });
    if (right) n.say('legendPlace');
    return { mode: 'table' };
  }
  const last = calcs.some((c) => reducerOf(c) === 'last');
  const other = calcs.filter((c) => reducerOf(c) !== 'last');
  if (other.length > 0) n.say('legendValues', { values: other.join(', ') });
  return { mode: 'list', placement: right ? 'right' : 'bottom', value: last ? 'last' : 'none' };
}

const NULLS_ZERO = 'zeroNulls';
const HALF = (v: number): number => Math.round(v * 2) / 2;

/** A time chart's style: every member the source leaves out has the source's default, not ours. */
export function lineOptions(raw: Rec, n: Notes): Options {
  const c = rec(raw, 'fieldConfig', 'defaults', 'custom');
  const o: Options = {};
  const draw = one(OPTION_VALUES.drawStyle, text(c, 'drawStyle'));
  if (draw !== undefined && draw !== 'line') o.drawStyle = draw;
  o.lineWidth = HALF(clamp(number(c, 'lineWidth') ?? 1, 0, 10));
  o.fillOpacity = Math.round(clamp(number(c, 'fillOpacity') ?? 0, 0, 100));
  const gradient = one(OPTION_VALUES.gradientMode, text(c, 'gradientMode'));
  if (gradient !== undefined && gradient !== 'none') o.gradientMode = gradient;
  const style = text(c, 'lineStyle', 'fill');
  if (style === 'dash' || style === 'square') {
    o.lineStyle = 'dash';
    const [on, off] = list(c, 'lineStyle', 'dash');
    const px = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) ? Math.round(clamp(v, 1, 64)) : null;
    const [a, b] = [px(on), px(off)];
    if (a !== null && b !== null) o.dash = [a, b];
  } else if (style === 'dot') o.lineStyle = 'dot';
  const shape = one(OPTION_VALUES.lineInterpolation, text(c, 'lineInterpolation'));
  if (shape !== undefined && shape !== 'linear') o.lineInterpolation = shape;
  const span = own(c, 'spanNulls');
  if (flag(c, NULLS_ZERO)) o.nulls = 'zero';
  else if (span === true) o.nulls = 'connect';
  else if (typeof span === 'number' && span >= 1) {
    o.nulls = 'connect';
    o.connectBelowMs = Math.round(span);
  }
  const gap = own(c, 'insertNulls');
  if (typeof gap === 'number' && gap >= 1) o.gapAboveMs = Math.round(gap);
  const points = one(OPTION_VALUES.showPoints, text(c, 'showPoints'));
  if (points !== undefined && points !== 'auto') o.showPoints = points;
  const size = number(c, 'pointSize');
  if (size !== null && (points === 'always' || draw === 'points'))
    o.pointSize = Math.round(clamp(size, 1, 40));
  if (draw === 'bars') {
    const w = number(c, 'barWidthFactor');
    if (w !== null) o.barWidth = clamp(w, 0.1, 1);
    const side = number(c, 'barAlignment');
    if (side === -1 || side === 1) o.barAlignment = side === -1 ? 'before' : 'after';
  }
  const stack = text(c, 'stacking', 'mode');
  if (stack === 'normal' || stack === 'percent') {
    o.stack = stack;
    const group = text(c, 'stacking', 'group');
    if (group !== '' && group !== 'A' && STACK_GROUP.test(group)) o.stackGroup = group;
  } else if (stack !== '' && stack !== 'none')
    n.say('overrideValues', { count: 1, what: `stacking ${stack}` });
  const transform = text(c, 'transform');
  if (transform === 'negative-Y') o.transform = 'negativeY';
  else if (transform !== '') n.say('lineOption', { what: transform });
  const tip = rec(raw, 'options', 'tooltip');
  const mode = { single: 'single', multi: 'all', none: 'hidden' }[text(tip, 'mode')];
  const sort = one(OPTION_VALUES.tooltipSort, text(tip, 'sort'));
  if (mode !== undefined || sort !== undefined) {
    o.tooltip = {
      ...(mode === undefined ? {} : { mode: mode as 'single' | 'all' | 'hidden' }),
      ...(sort === undefined ? {} : { sort }),
    };
  }
  return o;
}

export interface Reduced {
  readonly reducer: NonNullable<VisOptions['reducer']>;
  readonly notes: readonly NoteCode[];
}

/** The one value of each series that a kind shows. `instant`: each has one sample. */
export function reducer(
  options: Rec,
  instant: boolean,
  n: Notes,
): NonNullable<VisOptions['reducer']> {
  const r = rec(options, 'reduceOptions');
  const calcs = list(r, 'calcs').filter((c): c is string => typeof c === 'string');
  const name = calcs[0] ?? 'lastNotNull';
  const got = reducerOf(name);
  if (flag(r, 'values')) n.say('allValues');
  const fields = text(r, 'fields');
  if (fields !== '' && fields !== '/.*/') n.say('fieldFilter', { fields });
  if (calcs.length > 1) n.say('reducer', { reducer: calcs.join(', ') });
  if (got === null) {
    if (!instant) n.say('reducer', { reducer: name });
    return 'last';
  }
  // Of a range query these depend on how many points are asked for, thus on the step.
  if ((got === 'sum' || got === 'count') && !instant) n.say('reducerPoints', { reducer: name });
  return got;
}

const span = (d: Rec): { min?: number; max?: number } => {
  const [min, max] = [number(d, 'min'), number(d, 'max')];
  return {
    ...(min === null ? {} : { min }),
    ...(max === null || (min !== null && min >= max) ? {} : { max }),
  };
};

export function statOptions(raw: Rec, single: boolean, instant: boolean, n: Notes): Options {
  const o = rec(raw, 'options');
  const colour = text(o, 'colorMode');
  const text1 = text(o, 'textMode');
  const names = { value: 'value', value_and_name: 'valueAndName', name: 'name' }[text1];
  let textMode = names as Options['textMode'] | undefined;
  if (!single && textMode === 'value') {
    textMode = undefined;
    n.say('statOption', { what: 'textMode value' });
  }
  if (text1 === 'none') n.say('statOption', { what: 'textMode none' });
  if (flag(o, 'showPercentChange')) n.say('statOption', { what: 'showPercentChange' });
  const orientation = one(['horizontal', 'vertical'] as const, text(o, 'orientation'));
  return {
    reducer: reducer(o, instant, n),
    sort: 'none',
    ...(orientation === undefined ? {} : { orientation }),
    ...span(rec(raw, 'fieldConfig', 'defaults')),
    layout: single ? 'single' : 'grid',
    colourMode:
      colour === 'none' ? 'none' : colour.startsWith('background') ? 'background' : 'value',
    ...(textMode === undefined ? {} : { textMode }),
    graphMode: text(o, 'graphMode') === 'none' ? 'none' : 'sparkline',
  };
}

export function gaugeOptions(raw: Rec, instant: boolean, n: Notes): Options {
  const o = rec(raw, 'options');
  const d = rec(raw, 'fieldConfig', 'defaults');
  const s = span(d);
  if (
    (s.min === undefined || s.max === undefined) &&
    !['percent', 'percentunit'].includes(text(d, 'unit'))
  )
    n.say('gaugeScale');
  return {
    reducer: reducer(o, instant, n),
    sort: 'none',
    ...s,
    layout: flag(o, 'single') ? 'single' : 'grid',
    ...(own(o, 'showThresholdMarkers') === false ? { bands: false } : {}),
  };
}

export function barGaugeOptions(raw: Rec, instant: boolean, n: Notes): Options {
  const o = rec(raw, 'options');
  const mode = one(OPTION_VALUES.bargaugeMode, text(o, 'displayMode'));
  return {
    reducer: reducer(o, instant, n),
    sort: 'none',
    orientation: text(o, 'orientation') === 'vertical' ? 'vertical' : 'horizontal',
    ...span(rec(raw, 'fieldConfig', 'defaults')),
    mode: mode ?? 'gradient',
    ...(own(o, 'showUnfilled') === false ? { track: false } : {}),
  };
}

export function barChartOptions(raw: Rec, instant: boolean, n: Notes): Options {
  const o = rec(raw, 'options');
  const x = text(o, 'xField');
  const series = flag(o, 'bySeries');
  if (series) n.say('barsBySeries');
  const stacking = text(o, 'stacking');
  if (stacking === 'normal' || stacking === 'percent') n.say('unstacked');
  if (x === '' && !series) n.say('barsBySeries');
  return {
    reducer: reducer(o, instant, n),
    sort: 'none',
    ...(FILTER_LABEL.test(x) ? { categoryBy: x } : {}),
    orientation: text(o, 'orientation') === 'horizontal' ? 'horizontal' : 'vertical',
    ...(text(o, 'showValue') === 'never' ? { valueLabels: false } : {}),
    ...span(rec(raw, 'fieldConfig', 'defaults')),
  };
}

export function pieOptions(raw: Rec, instant: boolean, n: Notes): Options {
  const o = rec(raw, 'options');
  const shown = list(o, 'displayLabels').filter((x): x is string => typeof x === 'string');
  const label = one(OPTION_VALUES.labels, shown[0]);
  if (shown.length > 1) n.say('pieOption', { what: `displayLabels ${shown.join(', ')}` });
  const sort = { asc: 'valueAsc', none: 'none' }[text(o, 'sort')] ?? 'valueDesc';
  return {
    reducer: reducer(o, instant, n),
    sort: sort as 'valueAsc' | 'none' | 'valueDesc',
    donut: text(o, 'pieType') === 'donut',
    labels: label ?? 'none',
  };
}

export function histogramOptions(raw: Rec, n: Notes): Options {
  const o = rec(raw, 'options');
  const count = number(o, 'bucketCount');
  const size = number(o, 'bucketSize');
  if ((number(o, 'bucketOffset') ?? 0) !== 0) n.say('histogramOption', { what: 'bucketOffset' });
  // Ours groups by a label; the source has a histogram for each series unless they are combined.
  if (own(o, 'combine') !== true) n.say('histogramOption', { what: 'combine' });
  if (size !== null && size > 0 && size <= HIST_BINS.maxWidth)
    return { binMode: 'width', binWidth: size };
  if (count !== null && count >= 1) {
    return { binMode: 'count', binCount: Math.round(clamp(count, 1, HIST_BINS.maxCount)) };
  }
  return {};
}

export function logOptions(raw: Rec, n: Notes): Options {
  const o = rec(raw, 'options');
  const dedupe = { exact: 'exact', numbers: 'numbers', signature: 'signature' }[
    text(o, 'dedupStrategy')
  ];
  if (own(o, 'showTime') === false) n.say('logOption', { what: 'showTime' });
  if (flag(o, 'showLabels') || flag(o, 'showCommonLabels'))
    n.say('logOption', { what: 'showLabels' });
  return {
    wrap: flag(o, 'wrapLogMessage'),
    order: text(o, 'sortOrder') === 'Ascending' ? 'oldest' : 'newest',
    prettify: flag(o, 'prettifyLogMessage'),
    ...(dedupe === undefined ? {} : { dedupe: dedupe as 'exact' | 'numbers' | 'signature' }),
  };
}

/** A mapping's colour: a state, or one of the series colours for a colour that means none. */
function mapped(c: string, i: number): MappedColour {
  const s = colourState(c);
  if (c === '' || !s.sure) return { role: 'series', index: i % SERIES_COLOURS };
  return { role: 'state', state: s.state };
}

/** A state timeline's mappings; null for one that can't be carried. */
function mappings(xs: readonly unknown[], n: Notes): ValueMapping[] {
  const out: ValueMapping[] = [];
  let lost = 0;
  const label = (r: unknown, d: string): string => line(text(r, 'text') || d, MAX_MAPPING_TEXT);
  xs.forEach((m) => {
    const o = rec(m, 'options');
    const type = text(m, 'type');
    if (type === 'value') {
      for (const [k, r] of Object.entries(o)) {
        const v = Number(k);
        if (k.trim() === '' || !Number.isFinite(v) || !isRec(r)) lost += 1;
        else
          out.push({
            match: { kind: 'value', value: v },
            text: label(r, k),
            colour: mapped(text(r, 'color'), out.length),
          });
      }
    } else if (type === 'range') {
      const from = number(o, 'from') ?? -1e15;
      const to = number(o, 'to') ?? 1e15;
      if (!(from < to)) lost += 1;
      else {
        out.push({
          match: { kind: 'range', from, to },
          text: label(own(o, 'result'), `${String(from)}–${String(to)}`),
          colour: mapped(text(o, 'result', 'color'), out.length),
        });
        // Our range ends below its upper edge, the source's holds it.
        n.say('stateColours', { what: `${String(from)}–${String(to)}` });
      }
    } else if (type === 'special') {
      const match = { null: 'null', nan: 'nan', 'null+nan': 'null', true: 'true', false: 'false' }[
        text(o, 'match')
      ];
      const result = own(o, 'result');
      if (match === undefined) lost += 1;
      else {
        const got = importSpecialMapping(
          match as 'null',
          label(result, match),
          mapped(text(result, 'color'), out.length),
        );
        out.push(got.mapping);
      }
    } else if (type !== '') lost += 1;
  });
  if (lost > 0 || out.length > MAX_MAPPINGS)
    n.say('mappings', { count: lost + Math.max(0, out.length - MAX_MAPPINGS) });
  return out.slice(0, MAX_MAPPINGS);
}

export function stateOptions(raw: Rec, n: Notes): Options {
  const o = rec(raw, 'options');
  const got = mappings(list(raw, 'fieldConfig', 'defaults', 'mappings'), n);
  const steps = list(raw, 'fieldConfig', 'defaults', 'thresholds', 'steps');
  if (got.length === 0 || steps.length > 1) n.say('stateColours', { what: 'thresholds' });
  const show = one(OPTION_VALUES.showValues, text(o, 'showValue'));
  const height = number(o, 'rowHeight');
  const per = number(o, 'perPage');
  return {
    ...(got.length === 0 ? {} : { mappings: got }),
    ...(show === undefined ? {} : { showValues: show }),
    ...(height === null ? {} : { rowHeight: clamp(height, 0.5, 1) }),
    ...(per === null ? {} : { perPage: Math.round(clamp(per, 1, 100)) }),
  };
}

/** Options that a kind reads above, or that only size and place what it draws. */
const READ: Readonly<Record<string, readonly string[]>> = {
  every: [
    'legend',
    'tooltip',
    'reduceOptions',
    'orientation',
    'fieldOptions',
    'single',
    'bySeries',
    'alertThreshold',
  ],
  line: ['dataLinks'],
  stat: [
    'colorMode',
    'graphMode',
    'textMode',
    'showPercentChange',
    'percentChangeColorMode',
    'wideLayout',
  ],
  gauge: ['showThresholdMarkers', 'sizing', 'minVizWidth', 'minVizHeight'],
  bargauge: [
    'displayMode',
    'showUnfilled',
    'sizing',
    'minVizWidth',
    'minVizHeight',
    'maxVizHeight',
  ],
  barchart: [
    'xField',
    'stacking',
    'showValue',
    'barWidth',
    'groupWidth',
    'barRadius',
    'fullHighlight',
    'xTickLabelSpacing',
  ],
  pie: ['pieType', 'displayLabels', 'sort'],
  histogram: ['bucketCount', 'bucketSize', 'bucketOffset', 'combine'],
  logs: [
    'dedupStrategy',
    'enableLogDetails',
    'prettifyLogMessage',
    'showCommonLabels',
    'showLabels',
    'showTime',
    'sortOrder',
    'wrapLogMessage',
  ],
  heatmap: [
    'calculate',
    'color',
    'yAxis',
    'yBuckets',
    'cellGap',
    'cellRadius',
    'rowsFrame',
    'filterValues',
    'exemplars',
    'showValue',
  ],
  stateTimeline: ['showValue', 'rowHeight', 'perPage', 'alignValue', 'mergeValues', 'colWidth'],
  table: ['footer', 'sortBy', 'showHeader', 'frameIndex', 'cellHeight', 'showTypeIcons'],
};
/** The same of the `custom` members of a field configuration. */
const READ_CUSTOM = [
  'drawStyle',
  'lineWidth',
  'fillOpacity',
  'gradientMode',
  'lineStyle',
  'lineInterpolation',
  'spanNulls',
  NULLS_ZERO,
  'insertNulls',
  'showPoints',
  'pointSize',
  'barWidthFactor',
  'barMaxWidth',
  'barAlignment',
  'stacking',
  'transform',
  'axisLabel',
  'axisPlacement',
  'axisSoftMin',
  'axisSoftMax',
  'axisCenteredZero',
  'axisWidth',
  'axisColorMode',
  'scaleDistribution',
  'thresholdsStyle',
  'hideFrom',
  'cellOptions',
  'displayMode',
  'align',
  'width',
  'minWidth',
  'hidden',
  'filterable',
  'inspect',
];

/** Whether a setting says nothing: absent, off, empty or automatic. */
function idle(v: unknown): boolean {
  if (
    v === null ||
    v === undefined ||
    v === false ||
    v === '' ||
    v === 'auto' ||
    v === 'none' ||
    v === 'color'
  )
    return true;
  if (Array.isArray(v)) return v.length === 0;
  return isRec(v) && Object.values(v).every(idle);
}

/** The settings that are in the file, say something, and that nothing here reads. */
export function leftovers(raw: Rec, kind: string): string[] {
  const read = new Set([...(READ['every'] ?? []), ...(READ[kind] ?? [])]);
  const options = Object.entries(rec(raw, 'options')).filter(([k, v]) => !read.has(k) && !idle(v));
  const custom = Object.entries(rec(raw, 'fieldConfig', 'defaults', 'custom')).filter(
    ([k, v]) => !READ_CUSTOM.includes(k) && !idle(v),
  );
  return [...options, ...custom].map(([k]) => k);
}

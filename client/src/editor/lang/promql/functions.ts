/**
 * Everything that the Functions list offers, with the metrics it fits and the value it begins with (T09 §4.9). The words
 * are in `client/src/i18n/messages.promFunctions.ts`. Functions that the database refuses, or that have no use on a chart,
 * are read and shown, but not here.
 */
import type { MetricKind } from './facts';

export type FnGroup =
  | 'counters'
  | 'combine'
  | 'histograms'
  | 'overTime'
  | 'time'
  | 'twoMetrics'
  | 'number'
  | 'maths'
  | 'labels';

export type Fits = 'counter' | 'histogram' | 'gauge';

/** What a person may choose of a step. */
export type FnField =
  | 'window'
  | 'step'
  | 'number'
  | 'numbers'
  | 'labels'
  | 'each'
  | 'unit'
  | 'bool'
  | 'text'
  | 'limit'
  | 'metric'
  | 'replace'
  | 'join';

interface Entry {
  readonly group: FnGroup;
  /** As the text has it. */
  readonly name: string;
  readonly fits: Fits | null;
  readonly fields: readonly FnField[];
  /** The value a first press writes. */
  readonly window?: string;
  readonly numbers?: readonly string[];
  readonly text?: string;
  /** The part of the page that offers it; its fields come with part 4. */
  readonly part: 3 | 4;
}

const of =
  (group: FnGroup, fits: Fits | null, fields: readonly FnField[], part: 3 | 4 = 3) =>
  (name: string, more: Partial<Entry> = {}): Entry => ({
    group,
    name,
    fits,
    fields,
    part,
    ...more,
  });

const counter = of('counters', 'counter', ['window']);
const combine = of('combine', null, ['labels']);
const histogram = of('histograms', 'histogram', [], 4);
const over = of('overTime', 'gauge', ['window', 'step']);
const clock = of('time', null, []);
const two = of('twoMetrics', null, ['metric'], 4);
const number = of('number', null, ['number']);
const compare = of('number', null, ['number', 'bool']);
const maths = of('maths', null, []);

const HOUR = { window: '1h' } as const;

export const FUNCTIONS = {
  rate: counter('rate', { window: '$__rate_interval', fields: ['window', 'unit'] }),
  irate: counter('irate', { window: '$__rate_interval', fields: ['window', 'unit'] }),
  increase: counter('increase', HOUR),
  resets: counter('resets', HOUR),

  sum: combine('sum'),
  avg: combine('avg'),
  min: combine('min'),
  max: combine('max'),
  count: combine('count'),
  group: combine('group'),
  stddev: combine('stddev'),
  stdvar: combine('stdvar'),
  quantile: combine('quantile', { numbers: ['0.95'], fields: ['number', 'labels'] }),
  topk: combine('topk', { numbers: ['10'], fields: ['number', 'each'] }),
  bottomk: combine('bottomk', { numbers: ['10'], fields: ['number', 'each'] }),
  count_values: combine('count_values', { text: 'value', fields: ['text', 'labels'], part: 4 }),

  histogram_quantile: histogram('histogram_quantile', {
    numbers: ['0.95'],
    fields: ['number'],
    part: 3,
  }),
  histogram_average: histogram('_sum / _count'),
  histogram_share: histogram('_bucket / _count', { text: '0.5', fields: ['limit'] }),
  histogram_rate: histogram('_count'),

  avg_over_time: over('avg_over_time', { window: '15m' }),
  min_over_time: over('min_over_time', HOUR),
  max_over_time: over('max_over_time', HOUR),
  sum_over_time: over('sum_over_time', HOUR),
  count_over_time: over('count_over_time', HOUR),
  last_over_time: over('last_over_time', HOUR),
  present_over_time: over('present_over_time', HOUR),
  stddev_over_time: over('stddev_over_time', HOUR),
  stdvar_over_time: over('stdvar_over_time', HOUR),
  quantile_over_time: over('quantile_over_time', {
    ...HOUR,
    numbers: ['0.95'],
    fields: ['number', 'window', 'step'],
  }),
  delta: over('delta', HOUR),
  idelta: over('idelta', HOUR),
  deriv: over('deriv', HOUR),
  changes: over('changes', HOUR),

  offset: clock('offset', { window: '1d', fields: ['window'] }),
  at: clock('@', { text: 'end', fields: ['text'], part: 4 }),
  change: clock('/ offset', { window: '1d', fields: ['window'], part: 4 }),
  predict_linear: clock('predict_linear', {
    ...HOUR,
    fits: 'gauge',
    numbers: ['14400'],
    fields: ['number', 'window'],
  }),
  time_since: clock('time() -'),
  timestamp: clock('timestamp'),
  hour: clock('hour'),
  minute: clock('minute'),
  day_of_week: clock('day_of_week'),
  day_of_month: clock('day_of_month'),
  day_of_year: clock('day_of_year'),
  days_in_month: clock('days_in_month'),
  month: clock('month'),
  year: clock('year'),

  share_of: two('/ … * 100'),
  divide_by: two('/'),
  minus_metric: two('-'),
  plus_metric: two('+'),
  times_metric: two('*'),
  above_metric: two('>'),
  below_metric: two('<'),
  and: two('and'),
  unless: two('unless'),
  or: two('or'),
  label_from: two('group_left', { fields: ['metric', 'labels'] }),

  gt: compare('>', { numbers: ['0'] }),
  gte: compare('>=', { numbers: ['0'] }),
  lt: compare('<', { numbers: ['0'] }),
  lte: compare('<=', { numbers: ['0'] }),
  eq: compare('==', { numbers: ['0'] }),
  neq: compare('!=', { numbers: ['0'] }),
  times: number('*', { numbers: ['100'] }),
  divide: number('/', { numbers: ['100'] }),
  plus: number('+', { numbers: ['1'] }),
  minus: number('-', { numbers: ['1'] }),
  modulo: number('%', { numbers: ['60'] }),
  power: number('^', { numbers: ['2'] }),

  abs: maths('abs'),
  ceil: maths('ceil'),
  floor: maths('floor'),
  round: maths('round', { numbers: ['1'], fields: ['number'] }),
  clamp: maths('clamp', { numbers: ['0', '100'], fields: ['numbers'] }),
  clamp_min: maths('clamp_min', { numbers: ['0'], fields: ['number'] }),
  clamp_max: maths('clamp_max', { numbers: ['100'], fields: ['number'] }),
  sgn: maths('sgn'),
  sqrt: maths('sqrt'),
  exp: maths('exp'),
  ln: maths('ln'),
  log2: maths('log2'),
  log10: maths('log10'),
  sin: maths('sin'),
  cos: maths('cos'),
  tan: maths('tan'),
  asin: maths('asin'),
  acos: maths('acos'),
  atan: maths('atan'),
  sinh: maths('sinh'),
  cosh: maths('cosh'),
  tanh: maths('tanh'),
  asinh: maths('asinh'),
  acosh: maths('acosh'),
  atanh: maths('atanh'),
  deg: maths('deg'),
  rad: maths('rad'),

  label_replace: of('labels', null, ['replace'], 4)('label_replace'),
  label_join: of('labels', null, ['join'], 4)('label_join'),
  absent: of('labels', null, [])('absent'),
  absent_over_time: of('labels', null, ['window', 'step'])('absent_over_time', { window: '15m' }),
} satisfies Readonly<Record<string, Entry>>;

export type FnId = keyof typeof FUNCTIONS;

export interface PromFunction extends Entry {
  readonly id: FnId;
}

export const functionOf = (id: FnId): PromFunction => ({ id, ...FUNCTIONS[id] });

export const FN_IDS = Object.keys(FUNCTIONS) as readonly FnId[];

/** Whether a function has a meaning for a metric of this type. A type that isn't known fits everything. */
export function fitsKind(id: FnId, kind: MetricKind): boolean {
  const { fits } = functionOf(id);
  if (fits === null || kind === 'unknown') return true;
  if (fits === 'histogram') return kind === 'histogram';
  if (fits === 'counter') return kind === 'counter' || kind === 'histogram';
  return kind === 'gauge' || kind === 'summary';
}

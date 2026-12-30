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
  /** As the text has it, where that isn't the id. */
  readonly name?: string;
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
  (name?: string | Partial<Entry>, more?: Partial<Entry>): Entry => ({
    group,
    fits,
    fields,
    part,
    ...(typeof name === 'string' ? { name } : name),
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
  rate: counter({ window: '$__rate_interval', fields: ['window', 'unit'] }),
  irate: counter({ window: '$__rate_interval', fields: ['window', 'unit'] }),
  increase: counter(HOUR),
  resets: counter(HOUR),

  sum: combine(),
  avg: combine(),
  min: combine(),
  max: combine(),
  count: combine(),
  group: combine(),
  stddev: combine(),
  stdvar: combine(),
  quantile: combine({ numbers: ['0.95'], fields: ['number', 'labels'] }),
  topk: combine({ numbers: ['10'], fields: ['number', 'each'] }),
  bottomk: combine({ numbers: ['10'], fields: ['number', 'each'] }),
  count_values: combine({ text: 'value', fields: ['text', 'labels'], part: 4 }),

  histogram_quantile: histogram({
    numbers: ['0.95'],
    fields: ['number'],
    part: 3,
  }),
  histogram_average: histogram('_sum / _count'),
  histogram_share: histogram('_bucket / _count', { text: '0.5', fields: ['limit'] }),
  histogram_rate: histogram('_count'),

  avg_over_time: over({ window: '15m' }),
  min_over_time: over(HOUR),
  max_over_time: over(HOUR),
  sum_over_time: over(HOUR),
  count_over_time: over(HOUR),
  last_over_time: over(HOUR),
  present_over_time: over(HOUR),
  stddev_over_time: over(HOUR),
  stdvar_over_time: over(HOUR),
  quantile_over_time: over({
    ...HOUR,
    numbers: ['0.95'],
    fields: ['number', 'window', 'step'],
  }),
  delta: over(HOUR),
  idelta: over(HOUR),
  deriv: over(HOUR),
  changes: over(HOUR),

  offset: clock({ window: '1d', fields: ['window'] }),
  at: clock('@', { text: 'end', fields: ['text'], part: 4 }),
  change: clock('/ offset', { window: '1d', fields: ['window'], part: 4 }),
  predict_linear: clock({
    ...HOUR,
    fits: 'gauge',
    numbers: ['14400'],
    fields: ['number', 'window'],
  }),
  time_since: clock('time() -'),
  timestamp: clock(),
  hour: clock(),
  minute: clock(),
  day_of_week: clock(),
  day_of_month: clock(),
  day_of_year: clock(),
  days_in_month: clock(),
  month: clock(),
  year: clock(),

  share_of: two('/ … * 100'),
  divide_by: two('/'),
  minus_metric: two('-'),
  plus_metric: two('+'),
  times_metric: two('*'),
  above_metric: two('>'),
  below_metric: two('<'),
  and: two(),
  unless: two(),
  or: two(),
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

  abs: maths(),
  ceil: maths(),
  floor: maths(),
  round: maths({ numbers: ['1'], fields: ['number'] }),
  clamp: maths({ numbers: ['0', '100'], fields: ['numbers'] }),
  clamp_min: maths({ numbers: ['0'], fields: ['number'] }),
  clamp_max: maths({ numbers: ['100'], fields: ['number'] }),
  sgn: maths(),
  sqrt: maths(),
  exp: maths(),
  ln: maths(),
  log2: maths(),
  log10: maths(),
  sin: maths(),
  cos: maths(),
  tan: maths(),
  asin: maths(),
  acos: maths(),
  atan: maths(),
  sinh: maths(),
  cosh: maths(),
  tanh: maths(),
  asinh: maths(),
  acosh: maths(),
  atanh: maths(),
  deg: maths(),
  rad: maths(),

  label_replace: of('labels', null, ['replace'], 4)(),
  label_join: of('labels', null, ['join'], 4)(),
  absent: of('labels', null, [])(),
  absent_over_time: of('labels', null, ['window', 'step'])({ window: '15m' }),
} satisfies Readonly<Record<string, Entry>>;

export type FnId = keyof typeof FUNCTIONS;

export interface PromFunction extends Entry {
  readonly id: FnId;
  readonly name: string;
}

export const functionOf = (id: FnId): PromFunction => ({ id, name: id, ...FUNCTIONS[id] });

export const FN_IDS = Object.keys(FUNCTIONS) as readonly FnId[];

/** Whether a function has a meaning for a metric of this type. A type that isn't known fits everything. */
export function fitsKind(id: FnId, kind: MetricKind): boolean {
  const { fits } = functionOf(id);
  if (fits === null || kind === 'unknown') return true;
  if (fits === 'histogram') return kind === 'histogram';
  if (fits === 'counter') return kind === 'counter' || kind === 'histogram';
  return kind === 'gauge' || kind === 'summary';
}

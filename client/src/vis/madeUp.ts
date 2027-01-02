/**
 * Series that no source has, worked out of others (VIZ-153, T07-044): what those left out of a stack add up to, and the highest,
 * the average and the lowest of all at each time. The server makes the same of an answer it cuts (`prom/rest.go`). Pure.
 */
import { tp } from '../boards/t';
import type { SeriesFrame } from '../data/frames';
import type { LineStyle, SeriesStyle, VisSpec } from '../engine/api';
import { OTHER_COLOUR } from '../engine/canvas2d/seriesColour';
import { styleOf } from './style';

/** The part that the series left out of a stack add up to. */
export const OTHER_KEY = 'ffffffffffffffff';

/** The sides of a range, in the order that they stand in. */
export const SIDES = ['highest', 'average', 'lowest'] as const;
export type Side = (typeof SIDES)[number];

/** The key of a side of the `nth` range of a chart. */
export const sideKey = (side: Side, nth = 0): string =>
  `fffffffffff${nth.toString(16).padStart(3, '0')}0${String(SIDES.indexOf(side) + 1)}`;

/** Whether nobody can be asked about the series with this key. */
export const isMadeUp = (key: string): boolean =>
  key === OTHER_KEY || /^f{11}[0-9a-f]{3}0[123]$/.test(key);

const sameTimes = (a: Float64Array, b: Float64Array): boolean =>
  a === b || (a.length === b.length && a.every((t, i) => t === b[i]));

/** At each time of any of `series` the sum of their values, how many there are, and the highest and the lowest. */
function steps(series: readonly SeriesFrame[]) {
  const first = series[0]?.timestamps ?? new Float64Array();
  const isOne = series.every((s) => sameTimes(s.timestamps, first));
  const times = isOne
    ? first
    : Float64Array.from(new Set(series.flatMap((s) => [...s.timestamps]))).sort();
  const at = isOne ? null : new Map([...times].map((t, i) => [t, i]));
  const [sum, n] = [new Float64Array(times.length), new Float64Array(times.length)];
  const high = new Float64Array(times.length).fill(NaN);
  const low = new Float64Array(times.length).fill(NaN);
  for (const { timestamps, values } of series)
    for (let k = 0; k < values.length; k++) {
      const v = values[k] ?? NaN;
      if (Number.isNaN(v)) continue;
      const i = at === null ? k : (at.get(timestamps[k] ?? NaN) ?? 0);
      const isFirst = n[i] === 0;
      high[i] = isFirst ? v : Math.max(high[i] ?? v, v);
      low[i] = isFirst ? v : Math.min(low[i] ?? v, v);
      sum[i] = (sum[i] ?? 0) + v;
      n[i] = (n[i] ?? 0) + 1;
    }
  return { times, sum, n, high, low };
}

/** What `series` add up to at each time, a gap where none has a value; `n`: how many they are. */
export function otherOf(series: readonly SeriesFrame[], n = series.length): SeriesFrame {
  const { times, sum, n: there } = steps(series);
  return otherNamed(
    { timestamps: times, values: sum.map((v, i) => (there[i] === 0 ? NaN : v)) },
    n,
  );
}

/** What `n` that are left out are called together. */
export const otherName = (n: number): string =>
  tp('shown.other', { n: new Intl.NumberFormat('en-GB').format(n) });

/** `s` as the sum of `n` series. */
export const otherNamed = (
  { timestamps, values }: Pick<SeriesFrame, 'timestamps' | 'values'>,
  n: number,
): SeriesFrame => ({
  key: OTHER_KEY,
  labels: {},
  name: otherName(n),
  colourIndex: OTHER_COLOUR,
  timestamps,
  values,
});

const named = (
  side: Side,
  s: Pick<SeriesFrame, 'timestamps' | 'values'>,
  nth: number,
  of: string,
): SeriesFrame => ({
  key: sideKey(side, nth),
  labels: {},
  colourIndex: nth % OTHER_COLOUR,
  name: of === '' ? tp(`range.${side}`) : `${of} · ${tp(`range.${side}`)}`,
  timestamps: s.timestamps,
  values: s.values,
});

/** The range of `series`: its three sides, gaps where none has a value. `of`: what it is of, among others. */
export function rangeOf(series: readonly SeriesFrame[], nth = 0, of = ''): readonly SeriesFrame[] {
  const { times: timestamps, sum, n, high, low } = steps(series);
  const values = { highest: high, average: sum.map((v, i) => v / (n[i] ?? 0)), lowest: low };
  return SIDES.map((side) => named(side, { timestamps, values: values[side] }, nth, of));
}

/** The same of a server's answer, whose label `range` says which is which. */
export const rangeNamed = (series: readonly SeriesFrame[]): readonly SeriesFrame[] =>
  SIDES.flatMap((side) =>
    series.filter((s) => s.labels['range'] === side).map((s) => named(side, s, 0, '')),
  );

/** Whether it is the key of a side. */
export const isSide = (key: string): boolean => key !== OTHER_KEY && isMadeUp(key);

/** Whether `series` are ranges and nothing else. */
export const areSides = (series: readonly SeriesFrame[]): boolean =>
  series.length > 0 && series.every((s) => isSide(s.key));

/**
 * `series` in the order that ranges are drawn in, `keys` those of each: the band goes from the first of its group, the lowest,
 * which a log axis without room for a 0 takes for its floor; and the averages lie over all edges.
 */
export function drawnOrder(
  series: readonly SeriesFrame[],
  keys: readonly (readonly string[])[],
): readonly SeriesFrame[] {
  const at = new Map(
    keys.flatMap(([highest = '', average = '', lowest = ''], i) => [
      [lowest, 2 * i] as const,
      [highest, 2 * i + 1] as const,
      [average, 2 * keys.length + i] as const,
    ]),
  );
  return [...series].sort((a, b) => (at.get(a.key) ?? -1) - (at.get(b.key) ?? -1));
}

/** The opacity of a range's band, per cent: the grid and another band show through it. */
const BAND = 14;
const EDGE = 1;
const MIDDLE = 2.25;

/**
 * The styles of a range's sides on `spec`, by the keys they have there: a band from the highest to the lowest, its edges fine and
 * the average a strong line in it. All in one colour; `axis`, and how lines join, are of the lines that it is of.
 */
export function rangeStyles(
  spec: VisSpec,
  keys: readonly string[],
  given: Pick<SeriesStyle, 'colour' | 'axis'>,
): Readonly<Record<string, SeriesStyle>> {
  const { interpolation, negateY } = styleOf(spec);
  const line: LineStyle = {
    fill: null,
    stack: null,
    ...(interpolation === undefined ? {} : { interpolation }),
    ...(negateY === undefined ? {} : { negateY }),
  };
  const stack = { mode: 'band', group: keys[0] ?? '' } as const;
  const [highest = '', average = '', lowest = ''] = keys;
  return {
    [highest]: {
      ...given,
      own: { ...line, stack, width: EDGE, fill: { opacity: BAND, gradient: 'none' } },
    },
    [average]: { ...given, own: { ...line, width: MIDDLE } },
    [lowest]: { ...given, own: { ...line, stack, width: EDGE } },
  };
}

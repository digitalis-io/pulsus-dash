/**
 * Series that no source has, worked out of others (VIZ-153, T07-044): what those left out of a stack add up to, and the highest,
 * the average and the lowest of all at each time. The server makes the same of an answer it cuts (`prom/rest.go`). Pure.
 */
import { tp } from '../boards/t';
import type { SeriesFrame } from '../data/frames';
import type { LineStyle, SeriesStyle } from '../engine/api';
import { OTHER_COLOUR } from '../engine/canvas2d/seriesColour';
import { SIDES, sidesAt, sumAt, type Side } from './sides';
import { withoutFill } from './style';

export { SIDES, type Side } from './sides';

/** The part that the series left out of a stack add up to. */
export const OTHER_KEY = 'ffffffffffffffff';

/** The key of the `nth` such part of a chart with several stacks. */
export const otherKey = (nth: number): string =>
  nth === 0 ? OTHER_KEY : `fffffffffff${nth.toString(16).padStart(3, '0')}04`;

/** The key of a side of the `nth` range of a chart. */
export const sideKey = (side: Side, nth = 0): string =>
  `fffffffffff${nth.toString(16).padStart(3, '0')}0${String(SIDES.indexOf(side) + 1)}`;

/** Whether nobody can be asked about the series with this key. */
export const isMadeUp = (key: string): boolean =>
  key === OTHER_KEY || /^f{11}[0-9a-f]{3}0[1-4]$/.test(key);

/** What `series` add up to at each time, a gap where none has a value; `n`: how many they are. */
export const otherOf = (series: readonly SeriesFrame[], n = series.length): SeriesFrame =>
  otherNamed(sumAt(series), n);

/** What `n` that are left out are called together. `of`: which of them, among others. */
export const otherName = (n: number, of = ''): string =>
  [tp('shown.other', { n: new Intl.NumberFormat('en-GB').format(n) }), of]
    .filter((x) => x !== '')
    .join(', ');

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
  const { timestamps, values } = sidesAt(series);
  return SIDES.map((side) => named(side, { timestamps, values: values[side] }, nth, of));
}

/** The same of a server's answer, whose label `range` says which is which. */
export const rangeNamed = (series: readonly SeriesFrame[]): readonly SeriesFrame[] =>
  SIDES.flatMap((side) =>
    series.filter((s) => s.labels['range'] === side).map((s) => named(side, s, 0, '')),
  );

/** Whether it is the key of a side. */
export const isSide = (key: string): boolean => /^f{11}[0-9a-f]{3}0[123]$/.test(key);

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
 * The styles of a range's sides, by their `keys`: a band from the highest to the lowest, its edges fine and the average a strong
 * line in it. All in one colour; `axis`, and of `of` how lines join and whether they are mirrored, are of the lines that it is of.
 */
export function rangeStyles(
  of: LineStyle,
  keys: readonly string[],
  given: Pick<SeriesStyle, 'colour' | 'axis'>,
): Readonly<Record<string, SeriesStyle>> {
  const { interpolation, negateY } = of;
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

type Styles = Readonly<Record<string, SeriesStyle>>;

/** `styles` where the side `key` of a range is all that is drawn: there is nothing for a band to go to. */
export function sideAlone<S extends Styles | undefined>(styles: S, key: string): S | Styles {
  const own = isSide(key) ? styles?.[key]?.own : undefined;
  return own === undefined
    ? styles
    : { ...styles, [key]: { ...styles?.[key], own: withoutFill(own) } };
}

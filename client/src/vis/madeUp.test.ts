/** `unit:made-up`: series worked out of others (T07-044): what some add up to, the range of all, and how a range is drawn. */
import { describe, expect, it } from 'vitest';
import type { SeriesFrame } from '../data/frames';
import type { VisSpec } from '../engine/api';
import {
  drawnOrder,
  isMadeUp,
  isSide,
  OTHER_KEY,
  otherKey,
  otherOf,
  rangeNamed,
  rangeOf,
  rangeStyles,
  sideKey,
  SIDES,
} from './madeUp';
import { AUTO_STYLE, drawnOf, swatchShapes } from './style';

const s = (key: string, at: number[], values: number[]): SeriesFrame => ({
  key: key.padStart(16, '0'),
  labels: { k: key },
  timestamps: Float64Array.from(at),
  values: Float64Array.from(values),
});
const ab = [s('a', [0, 1, 2], [1, NaN, NaN]), s('b', [0, 2, 3], [-5, NaN, 4])];

describe('unit:made-up', () => {
  it('adds up what there is at each time, and has a gap where there is nothing', () => {
    const other = otherOf(ab);
    expect([...other.timestamps]).toEqual([0, 1, 2, 3]);
    expect([...other.values]).toEqual([-4, NaN, NaN, 4]);
    expect(other).toMatchObject({ key: OTHER_KEY, name: 'Other (2)', labels: {} });
    expect(otherOf(ab, 1402).name).toBe('Other (1,402)');
  });

  it('has the highest, the average and the lowest of all at each time', () => {
    const range = rangeOf(ab);
    expect(range.map((x) => [x.name, ...x.values])).toEqual([
      ['Highest', 1, NaN, NaN, 4],
      ['Average', -2, NaN, NaN, 4],
      ['Lowest', -5, NaN, NaN, 4],
    ]);
    expect(rangeOf(ab, 1, 'B').map((x) => x.name)).toEqual([
      'B · Highest',
      'B · Average',
      'B · Lowest',
    ]);
  });

  it('knows a server’s range by its label, whatever its order', () => {
    const sent = ['lowest', 'highest', 'average'].map((range, i) => ({
      ...s('c', [0], [i]),
      labels: { range },
    }));
    expect(rangeNamed(sent).map((x) => [x.name, ...x.values])).toEqual([
      ['Highest', 1],
      ['Average', 2],
      ['Lowest', 0],
    ]);
  });

  it('keys are keys of series, each of its own, and told from a source’s', () => {
    const sides = [0, 1, 9].flatMap((i) => SIDES.map((side) => sideKey(side, i)));
    const keys = [OTHER_KEY, otherKey(1), ...sides];
    expect(new Set(keys).size).toBe(11);
    expect(keys.filter(isSide)).toEqual(sides);
    expect(otherKey(0)).toBe(OTHER_KEY);
    expect(keys.every((k) => /^[0-9a-f]{16}$/.test(k) && isMadeUp(k))).toBe(true);
    expect(isMadeUp('fffffffffff0000a')).toBe(false);
  });

  it('fills the band from the lowest, draws the average last, and adds nothing up', () => {
    const keys = SIDES.map((side) => sideKey(side));
    const spec: VisSpec = {
      kind: 'line',
      title: '',
      unit: { kind: 'none' },
      seriesStyle: rangeStyles(AUTO_STYLE, keys, { colour: 0 }),
    };
    const series = drawnOrder(rangeOf([s('a', [0, 1], [8, 2]), s('b', [0, 1], [-4, 0])]), [keys]);
    expect(series.map((x) => x.name)).toEqual(['Lowest', 'Highest', 'Average']);
    const drawn = drawnOf(series, spec);
    expect(drawn.series.map((x) => [...x.values])).toEqual([
      [-4, 0],
      [8, 2],
      [2, 1],
    ]);
    expect(drawn.bases.map((b) => (b === null ? null : [...b]))).toEqual([null, [-4, 0], null]);
    const shape = swatchShapes(spec, keys);
    expect(keys.map((k) => shape?.(k))).toEqual(['edge', 'middle', 'edge']);
  });
});

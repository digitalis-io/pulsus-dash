/**
 * unit:style-geometry, the stacks (T27 §10 S2; #405, T27-004): groups apart, a missing sample adds
 * 0, percent shares, sum 0, negative piles; and the style the panel options resolve to (T27-003).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SeriesFrame } from '../data/frames';
import type { LineStyle, SeriesStyle, VisSpec } from '../engine/api';
import {
  BOARD_STYLE,
  COUNT_STYLE,
  drawnOf,
  plainOf,
  plainOptions,
  resolveOwn,
  resolveStyle,
  stackedOf,
  stackSeries,
  styleFor,
  styleGroups,
  styleSignature,
  withoutFill,
} from './style';

const series = (key: string, ts: number[], vs: number[]): SeriesFrame => ({
  key,
  labels: { s: key },
  timestamps: Float64Array.from(ts),
  values: Float64Array.from(vs),
});
const style = (mode: 'normal' | 'percent', group = 'A'): LineStyle => ({
  fill: { opacity: 40, gradient: 'none' },
  stack: { mode, group },
});
const arr = (a: Float64Array | null | undefined): number[] => Array.from(a ?? []);

describe('unit:style-geometry stacks (S2)', () => {
  it('normal stacks pile in legend order; groups A and B are independent', () => {
    const s = [
      series('0000000000000001', [0, 1, 2], [1, 2, 3]),
      series('0000000000000002', [0, 1, 2], [10, 20, 30]),
      series('0000000000000003', [0, 1, 2], [5, 5, 5]),
    ];
    const groupOf: Record<string, string> = {
      '0000000000000001': 'A',
      '0000000000000002': 'B',
      '0000000000000003': 'A',
    };
    const f = stackSeries(s, (k) => style('normal', groupOf[k]));
    expect(arr(f.series[0]?.values)).toEqual([1, 2, 3]);
    expect(arr(f.bases[0])).toEqual([0, 0, 0]);
    // B alone.
    expect(arr(f.series[1]?.values)).toEqual([10, 20, 30]);
    expect(arr(f.bases[1])).toEqual([0, 0, 0]);
    // A's second member on A's first.
    expect(arr(f.series[2]?.values)).toEqual([6, 7, 8]);
    expect(arr(f.bases[2])).toEqual([1, 2, 3]);
    expect(arr(f.raw[2])).toEqual([5, 5, 5]);
    expect(f.percent).toBe(false);
  });

  it('a missing sample adds 0 on the union times, and its own band shows the gap', () => {
    const s = [
      series('0000000000000001', [0, 2], [4, 6]),
      series('0000000000000002', [0, 1, 2], [1, 1, NaN]),
      series('0000000000000003', [0, 1, 2], [2, 2, 2]),
    ];
    const f = stackSeries(s, () => style('normal'));
    expect(arr(f.series[0]?.timestamps)).toEqual([0, 1, 2]);
    expect(arr(f.series[0]?.values)).toEqual([4, NaN, 6]);
    expect(arr(f.raw[0])).toEqual([4, NaN, 6]);
    expect(arr(f.series[1]?.values)).toEqual([5, 1, NaN]);
    expect(arr(f.series[2]?.values)).toEqual([7, 3, 8]);
    expect(arr(f.bases[2])).toEqual([5, 1, 6]);
  });

  it('percent of 1 and 3 is 25 % and 75 %; a sum of 0 gives every share 0', () => {
    const s = [
      series('0000000000000001', [0, 1], [1, 0]),
      series('0000000000000002', [0, 1], [3, 0]),
    ];
    const f = stackSeries(s, () => style('percent'));
    expect(arr(f.series[0]?.values)).toEqual([25, 0]);
    expect(arr(f.series[1]?.values)).toEqual([100, 0]);
    expect(arr(f.bases[1])).toEqual([25, 0]);
    expect(arr(f.raw[1])).toEqual([3, 0]);
    expect(f.percent).toBe(true);
  });

  it('negatives pile down from 0 in their own pile', () => {
    const s = [
      series('0000000000000001', [0, 1], [5, -2]),
      series('0000000000000002', [0, 1], [-3, -4]),
      series('0000000000000003', [0, 1], [2, 1]),
    ];
    const f = stackSeries(s, () => style('normal'));
    expect(arr(f.series[0]?.values)).toEqual([5, -2]);
    expect(arr(f.series[1]?.values)).toEqual([-3, -6]);
    expect(arr(f.bases[1])).toEqual([0, -2]);
    expect(arr(f.series[2]?.values)).toEqual([7, 1]);
    expect(arr(f.bases[2])).toEqual([5, 0]);
  });

  it('percent divides by the sum of absolute values, negatives included', () => {
    const s = [series('0000000000000001', [0], [3]), series('0000000000000002', [0], [-1])];
    const f = stackSeries(s, () => style('percent'));
    expect(arr(f.series[0]?.values)).toEqual([75]);
    expect(arr(f.series[1]?.values)).toEqual([-25]);
  });

  it('each axis piles on its own, and divides by its own sum (T27-004, #565)', () => {
    const s = [
      series('0000000000000001', [0, 1], [1, 2]),
      series('0000000000000002', [0, 1], [30, 60]),
      series('0000000000000003', [0, 1], [3, 2]),
    ];
    const right = (k: string): boolean => k === '0000000000000002';
    const f = stackedOf(s, style('normal'), right);
    expect(f.series.map((x) => arr(x.values))).toEqual([
      [1, 2],
      [30, 60],
      [4, 4],
    ]);
    expect(f.bases.map(arr)).toEqual([
      [0, 0],
      [0, 0],
      [1, 2],
    ]);
    expect(stackedOf(s, style('percent'), right).series.map((x) => arr(x.values))).toEqual([
      [25, 50],
      [100, 100],
      [100, 100],
    ]);
    // Cached per side: the same sides give the same frame, other sides another.
    expect(stackedOf(s, style('normal'), right)).toBe(f);
    expect(arr(stackedOf(s, style('normal')).series[2]?.values)).toEqual([34, 64]);
  });

  // The engine's `dash-scene/tests/style.rs` holds the same rows.
  type Nums = (number | 'NaN' | 'Infinity' | '-Infinity')[];
  interface StackCase {
    case: string;
    series: {
      t: Nums;
      v: Nums;
      axis?: 'right';
      /** Negated already (T27-005): the values are those drawn. */
      negate?: true;
      stack: { mode: 'normal' | 'percent'; group: string } | null;
    }[];
    out: { t: Nums; top: Nums; base: Nums | null; raw: Nums }[];
  }
  const rows = JSON.parse(
    readFileSync(join(process.cwd(), '..', 'engine', 'fixtures', 'style-stack.json'), 'utf8'),
  ) as StackCase[];

  it.each(rows.map((r) => [r.case, r] as const))('style-stack.json: %s', (_n, r) => {
    const s = r.series.map((x, i) => series(String(i), x.t.map(Number), x.v.map(Number)));
    const f = stackSeries(
      s,
      (k) => ({
        fill: 'auto',
        stack: r.series[Number(k)]?.stack ?? null,
        negateY: r.series[Number(k)]?.negate === true,
      }),
      (k) => r.series[Number(k)]?.axis === 'right',
    );
    r.out.forEach((o, i) => {
      expect(arr(f.series[i]?.timestamps)).toEqual(o.t.map(Number));
      expect(arr(f.series[i]?.values)).toEqual(o.top.map(Number));
      expect(f.bases[i] === null ? null : arr(f.bases[i])).toEqual(o.base?.map(Number) ?? null);
      expect(arr(f.raw[i])).toEqual(o.raw.map(Number));
    });
  });

  it('the fixture holds a stack per axis', () => {
    expect(rows.map((r) => r.case)).toEqual(
      expect.arrayContaining(['per-axis', 'per-axis-percent']),
    );
  });

  it('an unstacked series is drawn as it is, with no base', () => {
    const s = [series('0000000000000001', [0, 1], [1, 2])];
    const f = stackedOf(s, { fill: { opacity: 20, gradient: 'hue' }, stack: null });
    expect(f.series).toBe(s);
    expect(f.bases).toEqual([null]);
    // Cached per series list and style.
    expect(stackedOf(s, style('normal'))).toBe(stackedOf(s, style('normal')));
  });
});

describe('resolveStyle (T27-003, T27-004, §6)', () => {
  it('no style option is the ADR-0036 picture, with the board default points (#406)', () => {
    expect(resolveStyle(undefined)).toBe(BOARD_STYLE);
    expect(resolveStyle({ stack: 'none' })).toBe(BOARD_STYLE);
    expect(BOARD_STYLE).toEqual({ fill: 'auto', stack: null, points: 'auto' });
  });

  it('fill opacity, gradient, stack and group', () => {
    expect(resolveStyle({ fillOpacity: 30 })).toEqual({
      fill: { opacity: 30, gradient: 'none' },
      stack: null,
      points: 'auto',
    });
    expect(
      resolveStyle({ fillOpacity: 0, gradientMode: 'scheme', stack: 'percent', stackGroup: 'B' }),
    ).toEqual({
      fill: { opacity: 0, gradient: 'scheme' },
      stack: { mode: 'percent', group: 'B' },
      points: 'auto',
    });
    expect(resolveStyle({ stack: 'normal' })).toEqual({
      fill: 'auto',
      stack: { mode: 'normal', group: 'A' },
      points: 'auto',
    });
  });
});

/** A line spec of `n` series 0…n−1 with these entries, on two axes. */
const specOf = (
  panel: LineStyle,
  entries: readonly SeriesStyle[],
): Extract<VisSpec, { kind: 'line' }> => ({
  kind: 'line',
  title: 'T',
  unit: { kind: 'none' },
  style: panel,
  axes: [{ side: 'left' }, { side: 'right' }],
  seriesStyle: Object.fromEntries(entries.map((e, i) => [String(i), e])),
});

describe('unit:style-groups (#565, T27-010)', () => {
  // The engine's `dash-scene/tests/style.rs` holds the same rows.
  const cases = JSON.parse(
    readFileSync(join(process.cwd(), '..', 'engine', 'fixtures', 'style-groups.json'), 'utf8'),
  ) as {
    case: string;
    style: LineStyle;
    series: SeriesStyle[];
    groups: { side: string; series: number[] }[];
  }[];

  it.each(cases.map((c) => [c.case, c] as const))('style-groups.json: %s', (_n, c) => {
    const keys = c.series.map((_, i) => String(i));
    const got = styleGroups(specOf(c.style, c.series), keys);
    expect(got.map(({ side, series: x }) => ({ side, series: x }))).toEqual(c.groups);
  });

  it('without entries, one group in the panel style', () => {
    const spec: VisSpec = { kind: 'line', title: 'T', unit: { kind: 'none' }, style: BOARD_STYLE };
    expect(styleGroups(spec, ['0', '1'])).toEqual([
      { side: 'left', style: BOARD_STYLE, series: [0, 1] },
    ]);
  });

  it('a right series beside left ones is a plain line in both forms', () => {
    const options = {
      drawStyle: 'bars',
      fillOpacity: 40,
      lineWidth: 0,
      lineStyle: 'dash',
      lineInterpolation: 'smooth',
      stack: 'normal',
      transform: 'negativeY',
      gapAboveMs: 5,
    } as const;
    const plain = resolveOwn(plainOptions(options), {});
    expect(plain).toEqual(plainOf(resolveStyle(options)));
    expect(plain).toEqual({
      fill: null,
      stack: { mode: 'normal', group: 'A' },
      points: 'never',
      negateY: true,
      gapAboveMs: 5,
    });
    const spec = specOf(resolveStyle(options), [{}, { axis: 'right' }]);
    expect(styleFor(spec, '1', true)).toEqual(plain);
    expect(styleFor(spec, '1', false)).toBe(spec.style);
  });

  it('no fill where none may be drawn; a series of its fill alone is a line', () => {
    const fill = { opacity: 60, gradient: 'none' } as const;
    expect(withoutFill({ fill, stack: null, width: 0 })).toEqual({
      fill: null,
      stack: null,
      width: 1.5,
    });
    expect(withoutFill({ fill, stack: null, width: 0, draw: 'bars' }).width).toBe(0);
    expect(withoutFill({ fill: 'auto', stack: null })).toEqual({ fill: null, stack: null });
  });

  it('a series outside the stack, then on its own axis (fixture M)', () => {
    const m = [
      series('0', [0, 60_000], [1, 2]),
      series('1', [0, 60_000], [3, 4]),
      series('2', [0, 60_000], [4, 6]),
    ];
    const stack = resolveStyle({ stack: 'normal' });
    const out = { own: resolveOwn({ stack: 'normal' }, { stack: 'none' }) };
    const f = drawnOf(m, specOf(stack, [{}, {}, out]));
    expect(f.series.map((x) => arr(x.values))).toEqual([
      [1, 2],
      [4, 6],
      [4, 6],
    ]);
    expect(f.bases.map((b) => (b === null ? null : arr(b)))).toEqual([[0, 0], [1, 2], null]);
    const right = drawnOf(m, specOf(stack, [{}, { axis: 'right' }, out]));
    expect(arr(right.series[1]?.values)).toEqual([3, 4]);
  });

  it('each series its own transform and missing data', () => {
    const m = [series('0', [0, 1], [1, NaN]), series('1', [0, 1], [3, NaN])];
    const f = drawnOf(
      m,
      specOf(BOARD_STYLE, [{ own: { ...BOARD_STYLE, negateY: true } }, { own: COUNT_STYLE }]),
    );
    expect(f.series.map((x) => arr(x.values))).toEqual([
      [-1, NaN],
      [3, 0],
    ]);
    expect(f.raw.map(arr)).toEqual([
      [1, NaN],
      [3, NaN],
    ]);
  });
});

describe('styleSignature (plan #411 §4.4, U8)', () => {
  it('a line spec: the JSON of its style and axes; any other kind: null', () => {
    const spec = {
      kind: 'line',
      title: 'T',
      unit: { kind: 'none' },
      style: {
        fill: { opacity: 70, gradient: 'none' },
        stack: { mode: 'percent', group: 'A' },
      },
    } as const;
    const sig = styleSignature(spec);
    expect(sig).toContain('"stack":{"mode":"percent","group":"A"}');
    expect(JSON.parse(sig ?? 'null')).toEqual({ style: spec.style, axes: null });
    expect(
      styleSignature({ kind: 'stat', title: 'S', unit: { kind: 'none' } } as never),
    ).toBeNull();
  });
});

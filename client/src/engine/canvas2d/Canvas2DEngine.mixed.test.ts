/**
 * Series each in their own style in Canvas 2D (#565; T27-010, T27-014, T25-006), on a recording
 * context: every fill under every bar and every bar under every line whatever their groups, each
 * series in its own style, a right-axis series without one a plain line, one dim layer for the
 * unmatched plain lines of every group, a hover dimming the hovered one's axis alone, and each
 * axis hanging from its own 0.
 */
import { describe, expect, it } from 'vitest';
import type { FrameSummary, LineStyle, SeriesStyle, VisSpec } from '../api';
import { harness, seriesData, seriesFrame, type Harness } from '../../test/engineHarness';
import { opacity, seriesPalette } from '../../styles/tokens';
import type { RecordedOp } from '../../test/recordingContext';
import { plainOf } from '../../vis/style';
import { Canvas2DEngine } from './Canvas2DEngine';
import { seriesColourIndex, withAlpha } from './palette';

const T0 = 1_000_000;
const TS = Array.from({ length: 10 }, (_, i) => T0 + i * 1_000);
const W = { fromMs: T0, toMs: T0 + 9_000 };
const K = (j: number): string => j.toString(16).padStart(16, '0');
const PLAIN: LineStyle = { fill: null, stack: null };

const frameOf = (j: number, v: number) =>
  seriesFrame(
    K(j),
    TS,
    TS.map(() => v),
  );
const colour = (j: number): string =>
  seriesPalette.dark[seriesColourIndex(seriesFrame(K(j), [], []))] ?? '';

const line = (
  style: LineStyle,
  own: Readonly<Record<number, SeriesStyle>>,
  extra: Partial<Extract<VisSpec, { kind: 'line' }>> = {},
): VisSpec => ({
  kind: 'line',
  title: 'T',
  unit: { kind: 'none' },
  style,
  seriesStyle: Object.fromEntries(Object.entries(own).map(([j, s]) => [K(Number(j)), s])),
  ...extra,
});
const RIGHT = { axes: [{ side: 'left' }, { side: 'right' }] } as const;

function show(spec: VisSpec, values: readonly number[], then?: (h: Harness) => void): Harness {
  const h = harness(Canvas2DEngine);
  h.frame.setSpec(spec);
  h.frame.setData(seriesData(...values.map((v, k) => frameOf(k + 1, v))));
  h.frame.setTimeWindow(W);
  h.frame.resize(800, 240, 1);
  h.flush();
  if (then !== undefined) {
    // Only what the change draws.
    h.layer().ops.length = 0;
    then(h);
    h.flush();
  }
  return h;
}

const summary = (h: Harness): FrameSummary => {
  const s = h.a11y.at(-1);
  if (s === undefined) throw new Error('no a11y summary');
  return s;
};

/** Where `ops` strokes series `j`, and the widths. */
const strokesOf = (ops: readonly RecordedOp[], j: number): [number, number][] =>
  ops.flatMap((o, k): [number, number][] => {
    const s = typeof o.strokeStyle === 'string' ? o.strokeStyle.toUpperCase() : '';
    return o.op === 'stroke' && s.startsWith(colour(j).toUpperCase()) ? [[k, o.lineWidth]] : [];
  });
const barsOf = (ops: readonly RecordedOp[], j: number, alpha = 1): number[] =>
  ops.flatMap((o, k) =>
    o.op === 'fillRect' && o.fillStyle === withAlpha(colour(j), alpha) ? [k] : [],
  );

describe('Canvas 2D series in their own styles (#565)', () => {
  it('fills, then bars, then lines, whatever their groups', () => {
    const h = show(
      line(PLAIN, {
        2: { own: { ...PLAIN, fill: { opacity: 100, gradient: 'none' }, width: 4 } },
        3: { own: { ...PLAIN, draw: 'bars' } },
      }),
      [1, 5, 3],
    );
    const { ops } = h.layer();
    const fill = ops.findIndex((o) => o.op === 'fill');
    const bars = barsOf(ops, 3);
    const [a] = strokesOf(ops, 1);
    const [b] = strokesOf(ops, 2);
    expect(fill).toBeGreaterThan(0);
    expect(bars).toHaveLength(10);
    expect(bars[0] ?? 0).toBeGreaterThan(fill);
    expect(a?.[0] ?? 0).toBeGreaterThan(bars.at(-1) ?? Infinity);
    expect(b?.[0] ?? 0).toBeGreaterThan(a?.[0] ?? Infinity);
    expect([a?.[1], b?.[1]]).toEqual([1.5, 4]);
  });

  it('the automatic area of the plain series counts every shown one', () => {
    const area = (own: Readonly<Record<number, SeriesStyle>>) =>
      show(line({ fill: 'auto', stack: null }, own, { area: true }), [1, 2])
        .layer()
        .calls('addColorStop')
        .map((o) => String(o.args[1]).toUpperCase());
    const both = area({});
    const one = area({ 1: { own: { fill: 'auto', stack: null, draw: 'bars' } } });
    expect(both).toHaveLength(2 * one.length);
    expect(both.slice(one.length)).toEqual(one);
  });

  it('bars on the right stand on the right axis’s 0 (code review B1, 6)', () => {
    const axes = [
      { side: 'left', min: -10, max: 10 },
      { side: 'right', min: 0, max: 100 },
    ] as const;
    const h = show(
      line(PLAIN, { 2: { axis: 'right', own: { ...PLAIN, draw: 'bars' } } }, { axes }),
      [5, 20],
    );
    const { ops } = h.layer();
    const { plot } = summary(h);
    const rects = barsOf(ops, 2).map((k) => ops[k]?.args.map(Number) ?? []);
    expect(rects.length).toBeGreaterThan(0);
    for (const [, y = NaN, , height = NaN] of rects) {
      expect(y + height).toBeCloseTo(plot.y + plot.height, 6);
      expect(height).toBeCloseTo(plot.height * 0.2, 6);
    }
  });

  it('a right series without an own style is a plain line', () => {
    const styles: [LineStyle, number][] = [
      [{ fill: { opacity: 40, gradient: 'none' }, stack: null, dash: [8, 4], width: 3 }, 3],
      [{ fill: 'auto', stack: null, points: 'auto' }, 1.5],
      [{ fill: { opacity: 40, gradient: 'none' }, stack: null, width: 0 }, 1.5],
    ];
    for (const [style, width] of styles) {
      const h = show(line(style, { 2: { axis: 'right' } }, { ...RIGHT, area: true }), [1, 50]);
      const { ops } = h.layer();
      expect(strokesOf(ops, 2).map(([, w]) => w)).toEqual([width]);
      const paints = h
        .layer()
        .calls('addColorStop')
        .map((o) => String(o.args[1]).toUpperCase());
      expect(paints.some((p) => p.startsWith(colour(2).toUpperCase()))).toBe(false);
      expect(h.layer().calls('arc')).toHaveLength(style.points === 'auto' ? 10 : 0);
    }
  });

  it('a selection dims the plain lines of every group in one layer, the matched one last', () => {
    const spec = line(
      PLAIN,
      {
        2: { own: { ...PLAIN, width: 4 } },
        3: { own: { ...PLAIN, draw: 'bars' } },
        4: { axis: 'right' },
      },
      RIGHT,
    );
    const select = (j: number) => (h: Harness) => {
      h.frame.setSelection({ keys: [K(j)], fromMs: null, toMs: null });
    };
    const h = show(spec, [1, 5, 3, 7], select(1));
    const { ops } = h.layer();
    const draws = ops.flatMap((o, k) => (o.op === 'drawImage' ? [k] : []));
    expect(draws).toHaveLength(1);
    expect(ops[draws[0] ?? 0]?.globalAlpha).toBe(opacity.dimmed);
    expect(barsOf(ops, 3, opacity.dimmed)).toHaveLength(10);
    expect(strokesOf(ops, 2)).toEqual([]);
    expect(strokesOf(ops, 4)).toEqual([]);
    expect(strokesOf(ops, 1)[0]?.[0] ?? 0).toBeGreaterThan(draws[0] ?? Infinity);
    const bars = show(spec, [1, 5, 3, 7], select(3));
    expect(barsOf(bars.layer().ops, 3)).toHaveLength(10);
    expect(bars.layer().calls('drawImage')).toHaveLength(1);
    expect(strokesOf(bars.layer().ops, 1)).toEqual([]);
  });

  it('a hover dims the plain lines on its axis; the other axis and the bars stay', () => {
    const spec = line(
      PLAIN,
      {
        2: { own: { ...PLAIN, width: 4 } },
        3: { own: { ...PLAIN, draw: 'bars' } },
        4: { axis: 'right' },
      },
      RIGHT,
    );
    const h = show(spec, [1, 5, 3, 7], (x) => {
      x.frame.setEmphasis?.(K(1));
    });
    const { ops } = h.layer();
    expect(h.layer().calls('drawImage')).toHaveLength(1);
    expect(strokesOf(ops, 1).map(([, w]) => w)).toEqual([1.5 * 1.5]);
    expect(strokesOf(ops, 2)).toEqual([]);
    expect(strokesOf(ops, 4)).toHaveLength(1);
    expect(barsOf(ops, 3)).toHaveLength(10);
    // Bars neither start the emphasis nor take it.
    const none = show(spec, [1, 5, 3, 7], (x) => {
      x.frame.setEmphasis?.(K(3));
    });
    expect(none.layer().calls('drawImage')).toHaveLength(0);
  });

  it('each axis hangs from its own 0 (T27-005)', () => {
    const own = { own: { ...PLAIN, negateY: true } };
    const h = show(line(PLAIN, { 1: own, 2: { axis: 'right' } }, RIGHT), [3, 40]);
    expect(summary(h).valueAxis?.max).toBe(0);
    const labels = h
      .layer()
      .calls('fillText')
      .map((o) => String(o.args[0]));
    expect(labels).toContain('40');
    const right = show(
      line(PLAIN, { 2: { axis: 'right', own: { ...plainOf(PLAIN), negateY: true } } }, RIGHT),
      [3, 40],
    );
    expect(summary(right).valueAxis?.min).toBe(0);
    expect(
      right
        .layer()
        .calls('fillText')
        .map((o) => String(o.args[0])),
    ).toContain('0');
  });
});

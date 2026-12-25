// #849: a bar over time shows a value that existed; only counts of log lines are added up.
import { describe, expect, it } from 'vitest';
import type { FrameData, SelectEvent, VisSpec } from '../api';
import { harness, seriesData, seriesFrame, type Harness } from '../../test/engineHarness';
import { barFills } from '../../test/barFills';
import { last, xOf, yOf } from '../../test/cameraKit';
import { chartGrid } from '../../data/step';
import { Canvas2DEngine } from './Canvas2DEngine';
import { seriesPalette } from '../../styles/tokens';

const A = '000000000000000a';
const B = '000000000000000b';
const H = 3_600_000;
const BARS: VisSpec = {
  kind: 'bars',
  title: 'T',
  unit: { kind: 'none' },
  stacking: 'normal',
  categoryLabel: 'level',
  categoryOrder: ['a', 'b'],
};
const COUNTS: VisSpec = { ...BARS, counts: true };

function draw(spec: VisSpec, data: FrameData, spanMs: number, widthPx: number) {
  const h = harness(Canvas2DEngine);
  const sel: SelectEvent[] = [];
  h.frame.on('select', (e) => sel.push(e));
  h.frame.setSpec(spec);
  h.frame.setData(data);
  h.frame.setTimeWindow({ fromMs: 0, toMs: spanMs });
  h.frame.resize(widthPx, 200, 1);
  h.flush();
  return { h, sel, s: last(h) };
}
const one = (n: number, step: number, v: (i: number) => number, key = A, level = 'a') =>
  seriesFrame(
    key,
    Array.from({ length: n }, (_, i) => i * step),
    Array.from({ length: n }, (_, i) => v(i)),
    { level },
  );
/** The drawn bars' heights as values. */
function heights(h: Harness): number[] {
  const s = last(h);
  const px = yOf(s, 0) - yOf(s, 1);
  return barFills(h.layer(), new Set(seriesPalette.dark)).map((b) => b.args[3] / px);
}
function point(h: Harness, type: string, x: number, y: number): void {
  h.canvas.dispatchEvent(
    new PointerEvent(type, { clientX: x, clientY: y, button: 0, pointerId: 1, bubbles: true }),
  );
  h.flush();
}

describe('unit:bars-one-value (#849)', () => {
  it.each([300, 500, 1200].flatMap((w) => [1, 24, 168].map((h) => [w, h] as const)))(
    'a series of 100 is drawn as 100 on %i px over %i h, a bar a step',
    (width, hours) => {
      const step = chartGrid(0, hours * H, width, true)?.stepMs ?? 0;
      const n = (hours * H) / step;
      const { h, s } = draw(BARS, seriesData(one(n, step, () => 100)), hours * H, width);
      expect(s.binned).toBeUndefined();
      expect(s.valueAxis?.max).toBeLessThan(200);
      expect(heights(h)).toHaveLength(n);
      for (const v of heights(h)) expect(v).toBeCloseTo(100, 6);
      expect(s.plot.width / n).toBeGreaterThanOrEqual(4);
    },
  );

  it('1 440 steps on 400 px: still 100, the one step of 500 is seen, and the frame says so', () => {
    const data = seriesData(one(1_440, 60_000, (i) => (i === 701 ? 500 : 100)));
    const { h, sel, s } = draw(BARS, data, 24 * H, 400);
    expect(s.binned?.by).toBe('highest');
    expect(s.binned?.steps).toBeGreaterThan(1);
    expect(s.valueAxis?.max).toBeLessThan(1_000);
    const drawn = heights(h);
    expect(drawn.filter((v) => Math.abs(v - 500) < 1e-6)).toHaveLength(1);
    expect(drawn.filter((v) => Math.abs(v - 100) < 1e-6)).toHaveLength(drawn.length - 1);
    // The pointer and a click say the bar's own value and time.
    const x = xOf(s, 701 * 60_000);
    point(h, 'pointermove', x, yOf(s, 250));
    expect(h.hover.at(-1)).toMatchObject({ tMs: 701 * 60_000, rows: [{ key: A, value: 500 }] });
    point(h, 'pointerdown', x, yOf(s, 250));
    point(h, 'pointerup', x, yOf(s, 250));
    expect(sel.at(-1)?.item).toEqual({ kind: 'point', key: A, tMs: 701 * 60_000, value: 500 });
  });

  it('a stack is one moment, not a mixture', () => {
    // a and b take turns: 10 and 1. A mixture would be 20, every moment is 11.
    const data = seriesData(
      one(1_440, 60_000, (i) => (i % 2 === 0 ? 10 : 1)),
      one(1_440, 60_000, (i) => (i % 2 === 0 ? 1 : 10), B, 'b'),
    );
    const { h, s } = draw(BARS, data, 24 * H, 400);
    expect(s.valueAxis?.max).toBeLessThan(20);
    const bars = heights(h).sort((x, y) => x - y);
    expect(bars[0]).toBeCloseTo(1, 6);
    expect(bars.at(-1)).toBeCloseTo(10, 6);
  });

  it('log counts are added up, evenly: no bar of double height', () => {
    // A little under two steps a bar: one per pixel would give single and double bars.
    const n = 500;
    const { h, sel, s } = draw(COUNTS, seriesData(one(n, 60_000, () => 3)), n * 60_000, 400);
    const steps = s.binned?.steps ?? 0;
    expect(s.binned).toEqual({ steps, by: 'sum' });
    const drawn = heights(h);
    expect(drawn.reduce((a, b) => a + b, 0)).toBeCloseTo(3 * n, 3);
    for (const v of drawn.slice(0, -1)) expect(v).toBeCloseTo(3 * steps, 6);
    const x = xOf(s, 10.5 * steps * 60_000);
    point(h, 'pointermove', x, yOf(s, 1));
    expect(h.hover.at(-1)?.rows[0]?.value).toBe(3 * steps);
    point(h, 'pointerdown', x, yOf(s, 1));
    point(h, 'pointerup', x, yOf(s, 1));
    expect(sel.at(-1)?.item).toMatchObject({ value: 3 * steps });
  });
});

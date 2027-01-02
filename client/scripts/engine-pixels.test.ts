/** `unit:engine-pixels` (T05-005): what may differ between a WebGPU picture and the native renderer's. */
import { describe, expect, it } from 'vitest';
import { compareWithin, withoutGrid } from '../e2e/pixels.ts';

/** A ground of 20 with two grid lines of 34 and a stroke, 100 × 50. */
function chart() {
  const px = new Uint8Array(100 * 50 * 4).fill(255);
  for (let i = 0; i < 100 * 50; i++) {
    const row = Math.floor(i / 100);
    const v = row === 30 && i % 100 < 40 ? 200 : row === 10 || row === 20 ? 34 : 20;
    px.set([v, v, v], i * 4);
  }
  return { w: 100, h: 50, px };
}
const off = (by: number, pixels: number) => {
  const a = chart();
  for (let i = 0; i < pixels; i++) a.px[i * 4 + 1] = (a.px[i * 4 + 1] ?? 0) + by;
  return a;
};
const LIMITS = [
  { over: 16, pixels: 2 },
  { over: 8, pixels: 10 },
];

describe('unit:engine-pixels', () => {
  it('holds each limit by itself', () => {
    const ok = (by: number, pixels: number) =>
      compareWithin(chart(), off(by, pixels), LIMITS).isWithin;
    expect([ok(8, 5_000), ok(9, 10), ok(9, 11), ok(40, 2), ok(40, 3)]).toEqual([
      true,
      true,
      false,
      true,
      false,
    ]);
    expect(compareWithin(chart(), { ...chart(), w: 50, h: 100 }, LIMITS).isWithin).toBe(false);
  });

  it('a chart without its grid is within the wide limit alone, and not within both', () => {
    const { picture, pixels } = withoutGrid(chart());
    expect(pixels).toBe(200);
    expect(compareWithin(chart(), picture, LIMITS.slice(0, 1)).isWithin).toBe(true);
    const r = compareWithin(chart(), picture, LIMITS);
    expect(r.isWithin).toBe(false);
    expect(r.out).toBe(
      'largest channel difference 14; pixels over 16: 0 of at most 2, over 8: 200 of at most 10',
    );
  });
});

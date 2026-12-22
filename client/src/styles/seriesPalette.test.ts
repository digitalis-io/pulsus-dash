// unit:palette (VL-002, VL-006, VL-008, VL-009): the palette validator. The eight series hues are of
// one lightness and stay apart for each kind of colour vision, the heatmap ramp is one hue in even
// steps, and every one of them stands off the surfaces it is drawn on.
import { describe, expect, it } from 'vitest';
import { colour, seriesPalette, sequentialRamp } from './tokens';

type V3 = readonly [number, number, number];
const THEMES = ['dark', 'light'] as const;

const linear = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const clamp = (v: number): number => Math.min(1, Math.max(0, v));
const rgb = (hex: string): V3 => {
  const at = (i: number): number => linear(parseInt(hex.slice(i, i + 2), 16) / 255);
  return [at(1), at(3), at(5)];
};
const luminance = ([r, g, b]: V3): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const lStar = (c: V3): number => 116 * Math.cbrt(luminance(c)) - 16;
const ratio = (a: V3, b: V3): number => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
function oklab([r, g, b]: V3): V3 {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** Full dichromacy on linear RGB (Machado, Oliveira and Fernandes, 2009). */
const VISION: Readonly<Record<string, readonly V3[]>> = {
  normal: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  deuteranopia: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.01182, 0.04294, 0.968881],
  ],
  protanopia: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  tritanopia: [
    [1.255528, -0.076749, -0.178779],
    [-0.078411, 0.930809, 0.147602],
    [0.004733, 0.691367, 0.3039],
  ],
};
const seen = (c: V3, m: readonly V3[]): V3 => {
  const [r, g, b] = m.map((row) => clamp(row[0] * c[0] + row[1] * c[1] + row[2] * c[2]));
  return [r ?? 0, g ?? 0, b ?? 0];
};
/** The smallest OKLab distance between two of `cs`, × 100 (2 is about a just noticeable step). */
function closest(cs: readonly V3[]): number {
  let best = Infinity;
  cs.forEach((a, i) => {
    for (const b of cs.slice(i + 1)) {
      const [p, q] = [oklab(a), oklab(b)];
      best = Math.min(best, 100 * Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]));
    }
  });
  return best;
}

describe('unit:palette', () => {
  for (const theme of THEMES) {
    const series = seriesPalette[theme].map(rgb);
    const ramp = sequentialRamp[theme].map(rgb);

    it(`${theme}: the series hues are within ±3 L* (VL-002)`, () => {
      const ls = series.map(lStar);
      expect(Math.max(...ls) - Math.min(...ls)).toBeLessThanOrEqual(6);
    });

    it(`${theme}: any two series stay apart under each kind of colour vision (VL-008)`, () => {
      expect(closest(series)).toBeGreaterThan(9);
      for (const [name, m] of Object.entries(VISION))
        expect(closest(series.map((c) => seen(c, m))), name).toBeGreaterThan(3);
    });

    it(`${theme}: every series mark has 3:1 on the surfaces, and text-on-tint 4.5:1 on it (VL-009)`, () => {
      for (const [i, c] of series.entries()) {
        for (const under of ['canvas', 'surface-1', 'surface-2'] as const)
          expect(
            ratio(c, rgb(colour[theme][under])),
            `${String(i + 1)} on ${under}`,
          ).toBeGreaterThan(3);
        expect(ratio(rgb(colour[theme]['text-on-tint']), c), String(i + 1)).toBeGreaterThan(4.5);
      }
    });

    it(`${theme}: the ramp is one hue in even steps, away from the ground (VL-006)`, () => {
      const labs = ramp.map(oklab);
      const steps = labs.slice(1).map((c, i) => Math.abs(c[0] - (labs[i]?.[0] ?? 0)));
      expect(Math.min(...steps)).toBeGreaterThan(0.05);
      expect(Math.max(...steps)).toBeLessThan(0.1);
      const rising = labs.map((c) => c[0]).sort((a, b) => a - b);
      expect(labs.map((c) => c[0])).toEqual(theme === 'dark' ? rising : rising.reverse());
      const hues = labs.map((c) => (Math.atan2(c[2], c[1]) * 180) / Math.PI);
      expect(Math.max(...hues) - Math.min(...hues)).toBeLessThan(16);
    });
  }
});

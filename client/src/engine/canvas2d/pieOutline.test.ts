/**
 * `unit:pie-outline` (T22-001, T22-004): the wedges' hit areas and focus ring are the drawn shapes:
 * in `3d` the tilted top with the wall under it and the inner wall seen through the hole.
 */
import { describe, expect, it } from 'vitest';
import type { CategoryRow } from '../../data/frames';
import { dialScale, pieLayout, polar, type PieLayout } from './pieLayout';
import { rimOutline, wedgeOutline } from './pieOutline';

const rows = (values: readonly number[]): CategoryRow[] =>
  values.map((value, i) => ({
    key: String(i).padStart(16, '0'),
    labels: {},
    name: String(i),
    value,
    state: null,
    baseline: null,
    anomaly: null,
    members: null,
  }));

/** The polygons of a path of `M`, `L` and `Z` (the tilted outline's). */
const polygons = (d: string): [number, number][][] =>
  d
    .split('Z')
    .filter((s) => s.trim() !== '')
    .map((s) =>
      [...s.matchAll(/[ML] ?(-?[\d.]+) (-?[\d.]+)/g)].map((m): [number, number] => [
        Number(m[1]),
        Number(m[2]),
      ]),
    );

/** Even-odd inclusion of (x, y) in the path. */
function inside(d: string, x: number, y: number): boolean {
  let odd = false;
  for (const p of polygons(d)) {
    p.forEach(([x0, y0], i) => {
      const [x1, y1] = p[(i + 1) % p.length] ?? [0, 0];
      if (y0 > y !== y1 > y && x < x0 + ((y - y0) / (y1 - y0)) * (x1 - x0)) odd = !odd;
    });
  }
  return odd;
}
const hit = (l: PieLayout, x: number, y: number): number[] =>
  l.wedges.flatMap((w, i) => (inside(wedgeOutline(l, w), x, y) ? [i] : []));

describe('unit:pie-outline (3d)', () => {
  const l = pieLayout(rows([97, 2.7, 0.3]), 260, 260, true, '3d');

  it('the top is an ellipse with one wall of one height, inside the cell', () => {
    expect(l.squash).toBeLessThan(1);
    expect(l.depth).toBeCloseTo(l.r * 0.24);
    expect(l.cx + l.r).toBeLessThanOrEqual(260);
    expect(l.cy + l.r * l.squash + l.depth).toBeLessThan(260);
  });

  it('every point of the top, the front wall and the inner wall is one wedge’s', () => {
    const four = pieLayout(rows([1, 1, 1, 1]), 260, 260, true, '3d');
    for (let k = 0; k < 72; k++) {
      const a = -Math.PI / 2 + ((k + 0.5) / 72) * 2 * Math.PI;
      const want = [Math.floor(k / 18)];
      const top = polar(four, a, (four.r + four.inner) / 2);
      expect(hit(four, top.x, top.y), `top ${String(k)}`).toEqual(want);
      if (Math.sin(a) > 0) {
        const p = polar(four, a, four.r);
        const x = p.x - Math.sign(Math.cos(a)) * 0.2;
        expect(hit(four, x, p.y + four.depth - 1), `wall ${String(k)}`).toEqual(want);
        if (Math.sin(a) > 0.2) {
          expect(hit(four, x, p.y + four.depth + 2), `under ${String(k)}`).toEqual([]);
        }
      } else {
        const p = polar(four, a, four.inner - 0.2);
        const seen = Math.min(four.depth, -2 * Math.sin(a) * four.inner * four.squash);
        if (seen > 4) {
          expect(hit(four, p.x, p.y + seen / 2), `inner ${String(k)}`).toEqual(want);
          expect(hit(four, p.x, p.y + four.depth + 2).length, `floor ${String(k)}`).toBeLessThan(2);
        }
      }
    }
    // The floor through the hole is no wedge's.
    expect(hit(four, four.cx, four.cy + four.inner * four.squash - 2)).toEqual([]);
  });

  it('one part of 100 % is the whole ring, without its hole', () => {
    const one = pieLayout(rows([1]), 260, 260, true, '3d');
    expect(hit(one, one.cx + 3, one.cy + one.inner * one.squash - 2)).toEqual([]);
    expect(hit(one, one.cx + 3, one.cy + one.r * one.squash + one.depth - 2)).toEqual([0]);
    const full = pieLayout(rows([1]), 260, 260, false, '3d');
    expect(hit(full, full.cx + 3, full.cy + 1)).toEqual([0]);
  });

  it('a tiny part has its own area and rim', () => {
    for (const w of l.wedges) {
      expect(polygons(wedgeOutline(l, w)).length).toBeGreaterThan(0);
      expect(rimOutline(l, w)).not.toBe('');
    }
  });
});

describe('unit:pie-outline (flat styles)', () => {
  it('are ring segments of the drawn radii', () => {
    for (const style of ['clean', 'dial'] as const) {
      const l = pieLayout(rows([3, 1]), 260, 260, true, style);
      expect(l.squash).toBe(1);
      expect(l.depth).toBe(0);
      const w = l.wedges[1];
      if (w === undefined) throw new Error('no wedge');
      expect(wedgeOutline(l, w)).toContain(`A ${l.r.toFixed(2)} ${l.r.toFixed(2)}`);
      expect(wedgeOutline(l, w)).toContain(`A ${l.inner.toFixed(2)} ${l.inner.toFixed(2)}`);
    }
  });

  it('a raised ring’s visible edge belongs to its parts, in front and in the hole', () => {
    const l = pieLayout(rows([1, 1, 1, 1]), 260, 260, true, 'raised');
    expect(l.squash).toBe(1);
    expect(l.depth).toBe(6);
    const at = (a: number, rad: number, down: number): number[] => {
      const p = polar(l, a, rad);
      return hit(l, p.x, p.y + down);
    };
    // The four parts run clockwise from 12 o'clock.
    expect(at(1, l.r, 3)).toEqual([1]);
    expect(at(2, l.r, 3)).toEqual([2]);
    expect(at(1.2, l.r, 8)).toEqual([]);
    expect(at(-1, l.inner, 3)).toEqual([0]);
    expect(at(-2, l.inner, 3)).toEqual([3]);
    expect(at(-1.2, l.inner, 8)).toEqual([]);
    // Behind, the edge is hidden: the top's own edge is the outline.
    expect(at(-1, l.r, -1)).toEqual([]);
  });

  it('a raised ring and its shadow stay in the cell', () => {
    for (const size of [120, 260, 420]) {
      const l = pieLayout(rows([3, 1]), size, size, true, 'raised');
      const s = Math.min(1, l.r / 110);
      expect(l.cy + l.r + 24 * s).toBeLessThanOrEqual(size + 0.01);
      expect(l.cy - l.r).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('unit:pie-dial-scale', () => {
  it('is drawn only where its longest marks fit, in height as in width', () => {
    for (const [w, h] of [
      [600, 104],
      [600, 112],
      [600, 126],
      [112, 600],
      [112, 112],
      [600, 128],
      [128, 128],
      [260, 260],
    ] as const) {
      const l = pieLayout(rows([3, 1]), w, h, true, 'dial');
      const over = l.r + 11.2 - Math.min(w, h) / 2;
      expect(dialScale(l), `${String(w)} × ${String(h)}`).toBe(Math.min(w, h) >= 128);
      if (dialScale(l)) expect(over).toBeLessThanOrEqual(0);
    }
  });
});

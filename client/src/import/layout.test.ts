/** The grid (#888 M4; VIZ-060). */
import { describe, expect, it } from 'vitest';
import { fits, overlaps } from '../boards/layout';
import { randomInts } from '../test/randomInts';
import { placeAll, type Placed } from './layout';

const p = (x: number, y: number, w: number, h: number, min = 3, part = 0): Placed => ({
  from: { x, y, w, h },
  min,
  part,
});

describe('grid', () => {
  it('halves both edges, so neighbours stay neighbours', () => {
    const got = placeAll([p(0, 0, 3, 8), p(3, 0, 3, 8), p(6, 0, 6, 8), p(12, 0, 12, 8)]);
    expect(got.map((g) => [g.x, g.w])).toEqual([
      [0, 2],
      [2, 1],
      [3, 3],
      [6, 6],
    ]);
    expect(placeAll([p(23, 0, 1, 8)])[0]).toMatchObject({ x: 11, w: 1 });
  });

  it('keeps the height on the screen, not below what the kind needs', () => {
    // Rows of 38 px become rows of 52 px.
    const h = (n: number, min: number): number | undefined => placeAll([p(0, 0, 24, n, min)])[0]?.h;
    expect([3, 4, 7, 8, 9].map((n) => h(n, 2))).toEqual([2, 3, 5, 6, 7]);
    expect([1, 3, 4].map((n) => h(n, 3))).toEqual([3, 3, 3]);
  });

  it('starts a group at its first panel, and stacks the parts of a split one', () => {
    const from = { x: 0, y: 40, w: 24, h: 8 };
    const got = placeAll([{ from, min: 3, part: 0 }, { from, min: 3, part: 1 }, p(0, 48, 24, 8)]);
    expect(got.map((g) => g.y)).toEqual([0, 6, 12]);
  });

  it('fits a group that is a million rows long', () => {
    const got = placeAll([p(0, 0, 24, 8), p(0, 100_000, 24, 1000)]);
    expect(got.every(fits)).toBe(true);
    expect(got[1]?.y).toBe(6);
  });

  it('closes the gaps that the source closes when it opens a board', () => {
    // Each panel moves up until it touches one above it, in the source's own grid.
    const got = placeAll([
      p(0, 4, 12, 8),
      p(12, 9, 12, 8),
      p(0, 30, 24, 8),
      p(0, 40, 6, 4),
      p(6, 60, 6, 4),
    ]);
    expect(got.map((g) => g.y)).toEqual([0, 0, 6, 12, 12]);
    // Two that overlap in the file: the later one goes below.
    expect(placeAll([p(0, 0, 12, 8), p(6, 4, 12, 8)]).map((g) => g.y)).toEqual([0, 6]);
    // The parts of a split panel move together.
    const from = { x: 0, y: 20, w: 24, h: 8 };
    const parts = [0, 1].map((part) => ({ from, min: 3, part }));
    expect(placeAll([p(0, 0, 24, 8), ...parts, p(0, 28, 24, 8)]).map((g) => g.y)).toEqual([
      0, 6, 12, 18,
    ]);
  });

  it('never lets two overlap and keeps their order', () => {
    const rnd = randomInts(7);
    const seen = new Set<string>();
    for (let k = 0; k < 10_000; k++) {
      const panels: Placed[] = [];
      for (let n = rnd(9); n >= 0; n--) {
        const w = 1 + rnd(24);
        const next = p(rnd(25 - w), rnd(30), w, 1 + rnd(12), 2 + rnd(2));
        if (!panels.some((x) => overlaps(x.from, next.from))) panels.push(next);
      }
      seen.add(JSON.stringify(panels));
      const got = placeAll(panels);
      got.forEach((g, i) => {
        if (!fits(g)) throw new Error(JSON.stringify({ panels, got }));
        got.forEach((o, j) => {
          if (i < j && overlaps(g, o)) throw new Error(JSON.stringify({ panels, got }));
          // Panels that share a column in both grids: what was above stays above.
          const [a, b] = [panels[i]?.from, panels[j]?.from];
          if (
            a !== undefined &&
            b !== undefined &&
            a.y + a.h <= b.y &&
            a.x < b.x + b.w &&
            b.x < a.x + a.w &&
            g.x < o.x + o.w &&
            o.x < g.x + g.w &&
            g.y > o.y
          ) {
            throw new Error(JSON.stringify({ panels, got }));
          }
        });
      });
    }
    expect(seen.size).toBeGreaterThan(9000);
  });
});

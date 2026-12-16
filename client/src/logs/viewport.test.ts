// unit:log-viewport (T26 §10, #379): the list's position over its own index space, viewport 240 px
// over 24 px rows unless said (T26-060, T26-061, T26-063, T26-065, T26-066).
import { describe, expect, it } from 'vitest';
import { mulberry32 } from '../test/random';
import {
  Momentum,
  endPos,
  fractionOf,
  layoutRows,
  movePos,
  posAtFraction,
  shiftForEviction,
  wheelPixels,
  type RowHeights,
  type ScrollPos,
} from './viewport';

const VP = 240;

/** `n` rows of `px` (uniform), the sentinel `sentinel` px high. */
function fixed(n: number, sentinel = 40, px = 24): RowHeights & { calls: number } {
  const h = {
    length: n,
    uniformPx: px,
    calls: 0,
    heightAt(i: number): number {
      h.calls += 1;
      return i === n ? sentinel : px;
    },
  };
  return h;
}

/** `n` rows of `px[i]` (24 past the list), no `uniformPx`; the sentinel 40 px. */
function varied(n: number, px: number[]): RowHeights & { px: number[] } {
  return {
    length: n,
    px,
    heightAt(i: number): number {
      return i === n ? 40 : (px[i] ?? 24);
    },
  };
}

const pos = (index: number, offset: number): ScrollPos => ({ index, offset });

describe('unit:log-viewport', () => {
  it('move: by pixels, clamped at both ends', () => {
    const h = fixed(1000);
    const a = movePos(pos(0, 0), 100, h, VP);
    expect(a.pos).toEqual(pos(4, 4));
    expect(a.moved).toBe(100);
    const b = movePos(a.pos, -10, h, VP);
    expect(b.pos).toEqual(pos(3, 18));
    const c = movePos(b.pos, -1000, h, VP);
    expect(c.pos).toEqual(pos(0, 0));
    expect(c.moved).toBe(-90);
    // 10 rows and a 40 px sentinel: 280 px, so the end is 40 px down: row 1 at 16 px.
    const ten = fixed(10);
    expect(endPos(ten, VP)).toEqual(pos(1, 16));
    const d = movePos(pos(0, 0), 1_000_000, ten, VP);
    expect(d.pos).toEqual(pos(1, 16));
    expect(d.moved).toBe(40);
  });

  it('variable rows, layout', () => {
    const h = varied(1000, [24, 100]);
    const a = movePos(pos(0, 0), 50, h, VP);
    expect(a.pos).toEqual(pos(1, 26));
    // Row 0 measures 48: the position (row 1, 26 px into it) is kept.
    h.px[0] = 48;
    expect(movePos(a.pos, 0, h, VP).pos).toEqual(pos(1, 26));
    const l = layoutRows(pos(100, 5), VP, h);
    expect(l.first).toBe(90);
    expect(l.end).toBe(121);
    expect(l.above).toBe(240);
    expect(l.tops).toHaveLength(31);
    for (let k = 0; k < l.tops.length; k += 1) expect(l.tops[k]).toBe(24 * k);
    const ten = fixed(10);
    expect(layoutRows(endPos(ten, VP), VP, ten).end).toBe(11);
  });

  it('uniform, fraction, eviction', () => {
    const h = fixed(1_000_000);
    h.calls = 0;
    const end = movePos(pos(0, 0), 24 * 1_000_000, h, VP);
    expect(end.pos).toEqual(endPos(h, VP));
    expect(h.calls).toBeLessThanOrEqual(40);
    const rnd = mulberry32(379);
    const e = endPos(h, VP);
    for (let k = 0; k < 1000; k += 1) {
      const index = Math.floor(rnd() * e.index);
      const p = pos(index, Math.floor(rnd() * 24));
      const back = posAtFraction(fractionOf(p, h), h, VP);
      expect(back.index).toBe(p.index);
      expect(back.offset).toBeCloseTo(p.offset, 6);
    }
    expect(fractionOf(pos(500_000, 12), h)).toBeCloseTo(0.5000005, 12);
    expect(posAtFraction(1, h, VP)).toEqual(e);
    expect(shiftForEviction(pos(250_000, 7), 1000)).toEqual(pos(249_000, 7));
    expect(shiftForEviction(pos(250_000, 7), 300_000)).toEqual(pos(0, 0));
  });

  it('momentum, wheel px', () => {
    const m = new Momentum(1);
    let px = 0;
    for (let t = 0; t < 992; t += 16) px += m.step(16);
    px += m.step(8);
    expect(Math.abs(px - 310)).toBeLessThanOrEqual(1);
    for (let i = 0; i < 1000 && !m.done; i += 1) px += m.step(16);
    expect(m.done).toBe(true);
    expect(Math.abs(px - 318)).toBeLessThanOrEqual(1);
    expect(m.step(16)).toBe(0);
    expect(wheelPixels({ deltaY: 30, deltaMode: 0 }, VP)).toBe(30);
    expect(wheelPixels({ deltaY: 3, deltaMode: 1 }, VP)).toBe(72);
    expect(wheelPixels({ deltaY: 1, deltaMode: 2 }, VP)).toBe(216);
  });
});

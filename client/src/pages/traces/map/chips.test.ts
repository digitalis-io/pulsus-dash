/** `unit:map-chips` (T23-047): the share of a failing call stands on its own line, and on no name and no other share, whatever the map and its room. */
import { describe, expect, it } from 'vitest';
import { madeCalls } from '../../../test/madeCalls';
import { mulberry32 } from '../../../test/random';
import { mapOf } from './boxes';
import { chipRect, chipsOf, nameRect, type Chip } from './chips';
import { distance, pointAt } from './curves';
import { columnsOf, placed, type Placed, type Rect } from './layout';
import { badLines, drawnLines } from './Stage';

/** By a px at least: they are drawn at whole ones, and the letters are lower than their line. */
const meet = (a: Rect, b: Rect): boolean =>
  a.x + 1 < b.x + b.w && b.x + 1 < a.x + a.w && a.y + 1 < b.y + b.h && b.y + 1 < a.y + a.h;
const boxesUnder = (c: Chip, at: Placed): number =>
  [...at.rects.values()].filter((r) => meet(chipRect(c), r)).length;
const pairs = (all: readonly Chip[]): number =>
  all.reduce(
    (n, a, i) => n + all.slice(i + 1).filter((b) => meet(chipRect(a), chipRect(b))).length,
    0,
  );

type Made = readonly [Parameters<typeof madeCalls>[0], Parameters<typeof madeCalls>[1]];
function map(nodes: Made[0], calls: Made[1], w: number, h: number) {
  const data = mapOf(madeCalls(nodes, calls));
  const at = placed(columnsOf(data), w, h);
  return { at, of: badLines(data.lines, drawnLines(data.lines, at)) };
}

const FAILS = { count: 1000, failed: 0.12 };
/** As it was seen: the call from the entry to the third column runs behind the box between them. */
const BEHIND: Made = [
  {
    edge: {},
    dash: {},
    checkout: { tier: 1 },
    server: { tier: 1 },
    cart: { tier: 2 },
    inventory: { tier: 2 },
    orders: { tier: 2 },
    payments: { tier: 2 },
    pricing: { tier: 2 },
  },
  {
    'dash>server': {},
    'edge>checkout': {},
    'edge>cart': FAILS,
    'edge>pricing': {},
    'checkout>cart': {},
    'checkout>inventory': {},
    'checkout>orders': {},
    'checkout>payments': {},
    'checkout>pricing': {},
  },
];

describe('unit:map-chips', () => {
  it.each([
    [1180, 620],
    [700, 560],
    [340, 420],
  ])('a line behind a box has it beside the box, in a room of %i by %i', (w, h) => {
    const { at, of } = map(BEHIND[0], BEHIND[1], w, h);
    const [c] = chipsOf(of, at);
    if (c === undefined) throw new Error('no share');
    expect(boxesUnder(c, at)).toBe(0);
    expect(distance(c.curve, c.x, c.y, 1)).toBeLessThan(1);
  });

  it('stays in the middle where nothing is in its way', () => {
    const { at, of } = map({ a: {}, b: { tier: 1 } }, { 'a>b': FAILS }, 800, 500);
    expect(chipsOf(of, at)[0]?.t).toBe(0.5);
  });

  it('two that cross stand beside each other, each where the other line isn’t', () => {
    const { at, of } = map(
      { a: {}, b: {}, c: { tier: 1 }, d: { tier: 1 } },
      { 'a>d': FAILS, 'b>c': FAILS, 'a>c': {}, 'b>d': {} },
      1000,
      500,
    );
    const all = chipsOf(of, at);
    expect(all).toHaveLength(2);
    expect(pairs(all)).toBe(0);
  });

  it('a refresh moves none whose line is where it was, whichever fails most and whatever else fails now', () => {
    const { at, of } = map(BEHIND[0], BEHIND[1], 1180, 620);
    const before = chipsOf(of, at);
    const more = { ...BEHIND[1], 'edge>checkout': { ...FAILS, count: 9000 }, 'dash>server': FAILS };
    const next = map(BEHIND[0], { ...more, 'checkout>cart': FAILS }, 1180, 620);
    const now = chipsOf(next.of, next.at, before);
    expect(now.length).toBe(4);
    expect(now.find((c) => c.key === before[0]?.key)).toMatchObject({
      x: before[0]?.x,
      y: before[0]?.y,
    });
    expect(chipsOf([...next.of].reverse(), next.at, now).reverse()).toEqual(now);
  });

  it('on thousands of maps none lies on a name or beside the picture, and each on its own line', () => {
    let [shares, onBox, onEach] = [0, 0, 0];
    for (let seed = 1; seed <= 3000; seed++) {
      const r = mulberry32(seed);
      const n = 2 + Math.floor(r() * 40);
      const key = (i: number) => `s${String(i)}`;
      const tier = () => (r() < 0.05 ? null : Math.floor(r() * 7));
      const nodes = Object.fromEntries(
        Array.from({ length: n }, (_, i) => [key(i), { tier: tier() }]),
      );
      const any = () => key(Math.floor(r() * n));
      const calls = Object.fromEntries(
        Array.from({ length: Math.ceil(r() * 2 * n) }, () => [
          `${any()}>${any()}`,
          {
            rate: r() * 10,
            count: 1000,
            failed: r() < 0.5 ? ([0.06, 0.3, 0.9995, 1][Math.floor(r() * 4)] ?? 1) : 0,
          },
        ]),
      );
      const { at, of } = map(nodes, calls, 320 + r() * 1400, 300 + r() * 900);
      const all = chipsOf(of, at);
      expect(all.length).toBe(of.length);
      for (const c of all) {
        const room = chipRect(c);
        for (const b of at.rects.values()) expect(meet(room, nameRect(b)), key(seed)).toBe(false);
        expect(
          room.x >= 0 && room.y >= 0 && room.x + room.w <= at.w && room.y + room.h <= at.h,
        ).toBe(true);
        // Within the last column a line leaves the picture at the right: there it stands at the edge.
        const [x, y] = pointAt(c.curve, c.t);
        expect(c.x).toBeCloseTo(Math.min(x, at.w - room.w / 2), 6);
        expect(c.y).toBeCloseTo(y, 6);
        shares++;
        if (boxesUnder(c, at) > 0) onBox++;
      }
      onEach += pairs(all);
    }
    expect(shares).toBeGreaterThan(10_000);
    expect(onBox / shares).toBeLessThan(0.05);
    expect(onEach / shares).toBeLessThan(0.01);
  });

  it('hundreds of calls are no work', () => {
    const nodes = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`s${String(i)}`, { tier: i % 6 }]),
    );
    const calls = Object.fromEntries(
      Array.from({ length: 600 }, (_, i) => [
        `s${String(i % 60)}>s${String((i * 7 + 1 + (i % 11)) % 60)}`,
        FAILS,
      ]),
    );
    const { at, of } = map(nodes, calls, 1200, 700);
    expect(of).toHaveLength(12);
    let least = Infinity;
    for (let i = 0; i < 5; i++) {
      const t = performance.now();
      chipsOf(of, at);
      least = Math.min(least, performance.now() - t);
    }
    expect(least).toBeLessThan(40);
  });
});

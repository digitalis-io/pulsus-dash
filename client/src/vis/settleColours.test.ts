/**
 * unit:distinct-colours (#888; T02-005, VL-002): in one chart no two series look alike by accident while there are at
 * most eight, whatever order they come in.
 */
import { describe, expect, it } from 'vitest';
import { CALM_SERIES, levelColourIndex, seriesColourIndex } from '../engine/canvas2d/seriesColour';
import { settleColours, type Coloured } from './settleColours';

/** A small seeded generator, so a failure can be run again. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
const LEVELS = ['error', 'warn', 'info', 'debug', 'trace', 'fatal'];

/** `n` series of random keys; about a fifth of them chosen, and a fifth with a level, unless `plain`. */
function some(r: () => number, n: number, plain = false): Coloured[] {
  const pick = (k: number): number => Math.floor(r() * k);
  return Array.from({ length: n }, (_, i): Coloured => {
    const key = Array.from({ length: 16 }, () => pick(16).toString(16)).join('');
    const kind = plain ? 9 : pick(10);
    const labels: Record<string, string> =
      kind < 2 ? { level: LEVELS[pick(6)] ?? 'error', i: String(i) } : { i: String(i) };
    return kind === 2 || kind === 3 ? { key, labels, colourIndex: pick(8) } : { key, labels };
  });
}
const shuffled = <T>(r: () => number, xs: readonly T[]): T[] =>
  xs
    .map((x) => [r(), x] as const)
    .sort(([a], [b]) => a - b)
    .map(([, x]) => x);
const fixedOf = (x: Coloured): number | null => x.colourIndex ?? levelColourIndex(x.labels);
/** A series whose key's own colour is `own`; keys sort by `id`. */
const at = (id: number, own: number, o: Partial<Coloured> = {}): Coloured => ({
  key: `${id.toString(16).padStart(15, '0')}${String(own)}`,
  labels: {},
  ...o,
});
const list = (xs: readonly Coloured[]): (number | undefined)[] => {
  const got = settleColours(xs);
  return xs.map((x) => got.get(x.key));
};

describe('unit:distinct-colours', () => {
  it('random sets of up to eight: all told apart, but for what is chosen or a level', () => {
    const r = random(888);
    for (let n = 0; n < 2_000; n++) {
      const xs = some(r, 1 + Math.floor(r() * 8), n % 2 === 0);
      const got = settleColours(xs);
      expect(got.size).toBe(xs.length);
      const fixed = new Set<number>();
      for (const x of xs) {
        const f = fixedOf(x);
        if (f === null) continue;
        expect(got.get(x.key)).toBe(f);
        fixed.add(f);
      }
      const free = xs.filter((x) => fixedOf(x) === null).map((x) => got.get(x.key) ?? -1);
      expect(new Set(free).size).toBe(free.length);
      expect(free.some((i) => fixed.has(i) || i < 0 || i > 7)).toBe(false);
    }
  });

  it('any order of the answer gives the same colours', () => {
    const r = random(5);
    for (let n = 0; n < 500; n++) {
      const xs = some(r, 1 + Math.floor(r() * 14));
      const want = settleColours(xs);
      for (let k = 0; k < 4; k++) {
        const got = settleColours(shuffled(r, xs));
        for (const x of xs) expect(got.get(x.key)).toBe(want.get(x.key));
      }
    }
  });

  it('a series keeps its usual colour where it is free: only one that clashes moves, to the next free one', () => {
    const r = random(7);
    for (let n = 0; n < 500; n++) {
      const xs = some(r, 1 + Math.floor(r() * 8), true);
      const got = settleColours(xs);
      const usual = new Set(xs.map(seriesColourIndex));
      const kept = xs.filter((x) => got.get(x.key) === seriesColourIndex(x));
      expect(kept).toHaveLength(usual.size);
    }
    expect(list([at(1, 6), at(2, 6), at(3, 0)])).toEqual([6, 7, 0]);
    expect(list([at(1, 7), at(2, 7), at(3, 0)])).toEqual([7, 1, 0]);
  });

  it('two of one chosen colour, and two of one level, stay alike; the others avoid both', () => {
    const chosen = [at(1, 0, { colourIndex: 3 }), at(2, 1, { colourIndex: 3 }), at(3, 3)];
    expect(list(chosen)).toEqual([3, 3, 4]);
    const level = (l: string) => ({ labels: { level: l } });
    expect(list([at(1, 5), at(2, 0, level('error')), at(3, 0, level('fatal'))])).toEqual([6, 5, 5]);
    // A chosen colour goes before the level's own, and the level's doesn't move for it.
    expect(
      list([at(1, 0, { ...level('error'), colourIndex: 1 }), at(2, 0, level('warn'))]),
    ).toEqual([1, 1]);
  });

  it('two frames of one key are one series: they have its usual colour and take up one', () => {
    const twice = at(1, 3);
    expect(list([twice, { ...twice }])).toEqual([3, 3]);
    expect(list([twice, { ...twice }, at(2, 4)])).toEqual([3, 3, 4]);
    expect(list([twice, { ...twice }, at(2, 3)])).toEqual(list([twice, twice, at(2, 3)]));
    // Eight series, one of them twice, are still all told apart.
    const eight = Array.from({ length: 8 }, (_, i) => at(i, 3));
    expect(new Set(list([...eight, { ...(eight[0] ?? twice) }])).size).toBe(8);
    // Inside the time shown and beyond it: the one inside counts.
    expect(list([{ ...twice, beyond: true }, twice, at(2, 3)])).toEqual([3, 3, 4]);
  });

  it('past eight: the first eight by key are told apart, the others keep their own', () => {
    const xs = Array.from({ length: 12 }, (_, i) => at(i, i < 8 ? 3 : i % 8));
    const got = list(xs);
    expect(new Set(got.slice(0, 8)).size).toBe(8);
    expect(got.slice(8)).toEqual([0, 1, 2, 3]);
    // What is chosen leaves less room.
    const more = list([at(20, 0, { colourIndex: 7 }), ...xs]);
    expect(new Set(more.slice(0, 8)).size).toBe(8);
    expect(more.slice(8)).toEqual([3, 0, 1, 2, 3]);
  });

  it('a series outside the time shown changes no colour of one inside, and avoids them', () => {
    const inside = [at(5, 2), at(6, 2)];
    const got = list([at(1, 2, { beyond: true }), ...inside]);
    expect(got.slice(1)).toEqual(list(inside));
    expect(new Set(got).size).toBe(3);
    // A chosen one stays, also there.
    expect(list([at(1, 2, { beyond: true, colourIndex: 2 }), ...inside]).slice(1)).toEqual([2, 3]);
  });

  it('one by its value takes no colour of another, whether or not it is said to be inside', () => {
    const inside = [at(5, 2), at(6, 2)];
    for (const beyond of [undefined, false, true]) {
      const byValue = at(1, 2, { byValue: true, ...(beyond === undefined ? {} : { beyond }) });
      expect(list([byValue, ...inside]).slice(1)).toEqual(list(inside));
    }
  });

  it('within a smaller palette: a stat’s five calm colours', () => {
    const calm = (x: Coloured): number => CALM_SERIES[seriesColourIndex(x) % 5] ?? 0;
    const xs = Array.from({ length: 7 }, (_, i) => at(i, 1));
    const got = settleColours(xs, CALM_SERIES, calm);
    const five = xs.slice(0, 5).map((x) => got.get(x.key));
    expect(new Set(five)).toEqual(new Set(CALM_SERIES));
    expect(xs.slice(5).map((x) => got.get(x.key))).toEqual([2, 2]);
  });
});

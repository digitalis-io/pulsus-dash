/**
 * `unit:map-layout` and the map's part of `unit:sentences` (T23-047): which boxes need a look, how they are joined to 60, where
 * they stand, and what the map says of them.
 */
import { describe, expect, it } from 'vitest';
import type { Calls } from '../../../api/traces';
import { madeCalls } from '../../../test/madeCalls';
import cases from '../../../../../wire/fixtures/trace-tiers/tiers.json';
import { around, beside, mapOf, type MapBox, type MapData } from './boxes';
import { curve, nearest, pointAt } from './curves';
import { fold, MOST_BOXES, secondBy, secondOf } from './fold';
import { columnsOf, placed, placesOf, withGone } from './layout';
import { saidOf } from './said';
import { tiersOf } from './tiers';

const k = (name: string): string => `= string ${name}`;
const box = (m: MapData, name: string): MapBox => {
  const b = m.boxes.find((x) => x.key === k(name));
  if (b === undefined) throw new Error(`no ${name}`);
  return b;
};
const names = (b: readonly MapBox[]): string[] => b.map((x) => x.value?.value ?? x.key);
type Node = Partial<Calls['nodes'][number]>;
const one = (n: Node): MapBox => box(mapOf(madeCalls({ a: n }, {})), 'a');
const usual = { count: 1000, failed: 0, p95_ns: 10e6 };

describe('unit:map-layout', () => {
  it.each(cases)('tiers as the server tells them: $name', ({ links, begins, tiers }) => {
    const of = links.map(([from = 0, to = 0, calls = 0]) => ({ from, to, calls }));
    expect(tiersOf(begins.length, of, begins)).toEqual(tiers);
    expect(tiersOf(begins.length, [...of].reverse(), begins)).toEqual(tiers);
  });

  it('500 places and 2,000 calls, all in rings, are laid out at once', () => {
    const links = Array.from({ length: 2000 }, (_, i) => ({
      from: i % 500,
      to: (i * 7 + Math.floor(i / 500) + 1) % 500,
      calls: i,
    }));
    const began = performance.now();
    const t = tiersOf(500, links, []);
    expect(Math.max(...t)).toBeLessThan(500);
    expect(performance.now() - began).toBeLessThan(2000);
  });

  it.each<[string, Node, MapBox['look'], boolean]>([
    ['5 % failed', { failed: 0.05 }, null, false],
    ['over 5 %', { failed: 0.051 }, 'failed', false],
    ['under twice the usual', { failed: 0.3, usual: { ...usual, failed: 0.16 } }, null, false],
    ['twice the usual', { failed: 0.3, usual: { ...usual, failed: 0.15 } }, 'failed', false],
    ['of 99 calls', { failed: 1, count: 99 }, null, true],
    ['of 100 calls', { failed: 1, count: 100 }, 'failed', false],
    ['1.5 times the usual', { p95_ns: 15e6 }, null, false],
    ['over it', { p95_ns: 15.1e6 }, 'slow', false],
    ['the same of 99 calls', { p95_ns: 15.1e6, count: 99 }, null, false],
    ['and a usual of 19', { p95_ns: 15.1e6, usual: { ...usual, count: 19 } }, null, false],
    ['and one of 20', { p95_ns: 15.1e6, usual: { ...usual, count: 20 } }, 'slow', false],
  ])('what needs a look: %s', (_, n, look, few) => {
    expect(one(n)).toMatchObject({ look, few });
  });

  it('what only the callers see fail is told: an answer that came too late is well where it was made', () => {
    const calls = (failed: number, count = 200) =>
      mapOf(
        madeCalls({ a: {}, b: {}, c: {} }, { 'a>b': { failed, count }, 'c>b': { count: 200 } }),
      ).boxes.map((x) => x.seen);
    expect(calls(0.5)).toEqual([null, 0.25, null]);
    expect(calls(0.1)).toEqual([null, null, null]);
    // Where it says so itself, that is enough.
    const own = madeCalls({ a: {}, b: { failed: 0.4 } }, { 'a>b': { failed: 0.5 } });
    expect(mapOf(own).boxes[1]).toMatchObject({ look: 'failed', seen: null });
  });

  it('calls that may have been to it are told: a box that may be worse off than it looks', () => {
    // 100 calls of the sample are its own; `count` may be of all there were.
    const calls = (untold: { count: number; failed: number }, own: Node = {}, count = 100) =>
      mapOf(madeCalls({ a: {}, b: { ...own, untold } }, { 'a>b': { count } })).boxes[1];
    expect(calls({ count: 300, failed: 0.9 })).toMatchObject({
      look: 'untold',
      untold: { count: 300, failed: 0.9, most: 0.675 },
    });
    // If all were its own it would still be well, or there are too few to say.
    expect(calls({ count: 4, failed: 1 })).toMatchObject({ look: null, untold: { count: 4 } });
    expect(calls({ count: 40, failed: 1 }, {}, 10)?.look).toBeNull();
    expect(calls({ count: 300, failed: 0 })?.look).toBeNull();
    // What is known of it comes first.
    expect(calls({ count: 300, failed: 1 }, { failed: 0.5 })?.look).toBe('failed');
  });

  it('without a day before only failures count', () => {
    const [a, b] = mapOf(madeCalls({ a: { failed: 0.3 }, b: { p95_ns: 900e6 } }, {})).boxes;
    expect([a?.look, b?.look]).toEqual(['failed', 'slow']);
    const none = madeCalls({ a: { failed: 0.3 }, b: { p95_ns: 900e6 } }, {});
    const without = {
      ...none,
      nodes: none.nodes.map((n) => {
        const { usual, ...rest } = n;
        return usual === undefined ? n : rest;
      }),
    };
    expect(mapOf(without).boxes.map((x) => x.look)).toEqual(['failed', null]);
  });

  it('the same data in another order gives the same map, with the callers’ order', () => {
    const a = madeCalls({ a: {}, b: {}, x: {}, y: {}, z: {} }, { 'a>z': {}, 'a>x': {}, 'b>y': {} });
    const shown = columnsOf(mapOf(a)).map((c) => names(c.boxes));
    expect(shown).toEqual([
      ['a', 'b'],
      ['x', 'z', 'y'],
    ]);
    const turned = { ...a, nodes: [...a.nodes].reverse(), calls: [...a.calls].reverse() };
    expect(columnsOf(mapOf(turned)).map((c) => names(c.boxes))).toEqual(shown);
  });

  it('six columns at most; the last holds the rest; one that nobody is known to call is no entry', () => {
    const chain = 'abcdefgh'.split('');
    const a = madeCalls(
      { ...Object.fromEntries(chain.map((c) => [c, {}])), lone: { tier: null } },
      Object.fromEntries(chain.slice(1).map((c, i) => [`${chain[i] ?? ''}>${c}`, {}])),
    );
    const c = columnsOf(mapOf(a));
    expect(c.map((x) => [x.tier, x.andMore, names(x.boxes)])).toEqual([
      [0, false, ['a']],
      [1, false, ['b']],
      [2, false, ['c']],
      [3, false, ['d']],
      [4, false, ['e']],
      [5, true, ['f', 'g', 'h']],
      [null, false, ['lone']],
    ]);
  });

  it('a refresh moves nothing: a new box comes in, one that is gone keeps its place', () => {
    const first = mapOf(
      madeCalls({ a: {}, b: {}, c: {}, d: {} }, { 'a>b': {}, 'a>c': {}, 'a>d': {} }),
    );
    const was = columnsOf(first);
    // Another ring broken elsewhere, other callers, `c` not in the sample, `bb` new.
    const next = mapOf(
      madeCalls({ a: {}, d: {}, b: {}, bb: {} }, { 'a>d': {}, 'd>b': {}, 'a>bb': {} }),
    );
    const now = columnsOf(withGone(next, first.boxes, MOST_BOXES), placesOf(was));
    const [, second] = now;
    expect(names(second?.boxes ?? []).filter((n) => n !== 'bb')).toEqual(['b', 'c', 'd']);
    expect(second?.boxes).toHaveLength(4);
    expect(second?.boxes.find((b) => b.value?.value === 'c')).toMatchObject({
      gone: true,
      count: 0,
      look: null,
    });
  });

  it('no two boxes touch, and all are in the picture, in any room', () => {
    const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`s${String(i)}`, {}]));
    const lines = Object.fromEntries(
      Array.from({ length: 49 }, (_, i) => [`s0>s${String(i + 1)}`, {}]),
    );
    const columns = columnsOf(mapOf(madeCalls(many, lines)));
    for (const [w, h] of [
      [390, 500],
      [1400, 800],
    ] as const) {
      const p = placed(columns, w, h);
      const all = [...p.rects.values()];
      expect(p.w).toBeGreaterThanOrEqual(w);
      for (const [i, a] of all.entries()) {
        expect(a.x >= 0 && a.y >= 0 && a.x + a.w <= p.w && a.y + a.h <= p.h).toBe(true);
        for (const b of all.slice(i + 1))
          expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h < b.y || b.y + b.h < a.y).toBe(
            true,
          );
      }
    }
  });
});

describe('joined to 60', () => {
  /** 200 pods of ten services, one behind another; pods 3 and 57 fail. */
  const pods = (n = 200): Calls => {
    const nodes = Object.fromEntries(
      Array.from({ length: n }, (_, i) => [
        `p${String(i)}`,
        i === 3 || i === 57 ? { failed: 0.5 } : {},
      ]),
    );
    const lines = Object.fromEntries(
      Array.from({ length: n - 10 }, (_, i) => [`p${String(i)}>p${String(i + 10)}`, {}]),
    );
    return madeCalls(nodes, lines);
  };
  const by = { scope: 'resource', key: 'pod' } as const;
  const service = { scope: 'resource', key: 'service' } as const;
  const text = (value: string) => ({ type: 'string', value }) as const;
  const second = secondOf(
    by,
    Array.from({ length: 200 }, (_, i) => [
      { values: [text(`p${String(i)}`), text(`s${String(i % 10)}`)], count: 9 },
      { values: [text(`p${String(i)}`), text('other')], count: 1 },
    ])
      .flat()
      .map((r) => ({ ...r, failed: 0, p50_ns: 1, p95_ns: 1 })),
  );

  it('60 stay as they are', () => {
    const m = mapOf(pods(60));
    expect(fold(m, null, [])).toBe(m);
  });

  it('what needs a look stays single, the rest joins by the second attribute, nothing is lost', () => {
    const m = mapOf(pods());
    const f = fold(m, second, []);
    expect(f.boxes).toHaveLength(12);
    expect(names(f.boxes.filter((b) => b.of.length === 0)).sort()).toEqual(['p3', 'p57']);
    const s3 = f.boxes.find((b) => b.joined?.t === 'value' && b.joined.value?.value === 's3');
    expect(s3?.of).toHaveLength(19);
    expect(f.boxes.reduce((n, b) => n + Math.max(1, b.of.length), 0)).toBe(200);
    expect(f.boxes.reduce((n, b) => n + b.count, 0)).toBe(200_000);
  });

  it('what is chosen stays single, with those beside it', () => {
    const m = mapOf(pods());
    const f = fold(m, second, [...beside(m.lines, k('p15'))]);
    for (const p of ['p5', 'p15', 'p25']) expect(box(f, p).of).toEqual([]);
    expect(f.lines).toContainEqual(
      expect.objectContaining({ from: k('p5'), to: k('p15'), count: 100 }),
    );
  });

  it('what may have been to several is never added up', () => {
    const nodes = Object.fromEntries(
      Array.from({ length: 61 }, (_, i) => [`n${String(i)}`, { untold: { count: 3, failed: 1 } }]),
    );
    const f = fold(mapOf(madeCalls(nodes, {})), null, []);
    expect(f.boxes.filter((b) => b.of.length > 0).map((b) => b.untold)).toEqual([null]);
    expect(f.boxes.some((b) => b.of.length > 0 && b.few)).toBe(true);
  });

  it('never over 60, and a joined box says what is in it', () => {
    const all = Object.fromEntries(
      Array.from({ length: 300 }, (_, i) => [`p${String(i)}`, { failed: 0.01 * (i % 90) }]),
    );
    const m = mapOf(madeCalls(all, {}));
    const many = secondOf(
      by,
      Array.from({ length: 300 }, (_, i) => ({
        values: [text(`p${String(i)}`), text(`s${String(i % 150)}`)],
        count: 1,
        failed: 0,
        p50_ns: 1,
        p95_ns: 1,
      })),
    );
    for (const s of [many, null]) {
      const f = fold(m, s, []);
      expect(f.boxes.length).toBeLessThanOrEqual(MOST_BOXES);
      expect(f.boxes.some((b) => b.of.length > 0 && b.look === 'failed')).toBe(true);
      expect(f.boxes.reduce((n, b) => n + Math.max(1, b.of.length), 0)).toBe(300);
    }
  });

  it('lines are added up, and those within a box aren’t drawn', () => {
    const nodes = Object.fromEntries(
      Array.from({ length: 61 }, (_, i) => [`n${String(i)}`, { tier: i === 0 ? 0 : 1 }]),
    );
    const m = mapOf(
      madeCalls(nodes, {
        'n0>n1': { count: 30, rate: 3, failed: 0.5, waited: 1 },
        'n0>n2': { count: 10, rate: 1, failed: 0.1, waited: 0 },
        'n1>n2': {},
      }),
    );
    const f = fold(m, null, []);
    expect(f.boxes.map((b) => b.of.length).sort()).toEqual([0, 60]);
    expect(f.lines).toEqual([
      expect.objectContaining({ from: k('n0'), count: 40, rate: 4, failed: 0.4, waited: 0.75 }),
    ]);
  });

  it('by what they join: fewer values than boxes, not the same, and not one alone', () => {
    const items = [
      { attribute: by, values: 200 },
      { attribute: { intrinsic: 'name' } as const, values: 30 },
      { attribute: { scope: 'resource', key: 'host' } as const, values: 150 },
      { attribute: { scope: 'resource', key: 'region' } as const, values: 1 },
      { attribute: service, values: 10 },
    ];
    expect(secondBy(items, by, 200)).toEqual(service);
    expect(secondBy(items.slice(0, 4), by, 200)).toBeNull();
  });
});

describe('around a box', () => {
  const m = mapOf(
    madeCalls(
      { a: {}, b: {}, c: {}, d: {}, e: {} },
      { 'a>b': {}, 'b>c': {}, 'a>d': {}, 'd>e': {} },
    ),
  );
  it('all it calls and all who wait for it', () => {
    expect([...around(m.lines, k('b'))].sort()).toEqual([k('a'), k('b'), k('c')]);
    expect([...beside(m.lines, k('d'))].sort()).toEqual([k('a'), k('d'), k('e')]);
  });
});

describe('lines', () => {
  const r = (x: number, y: number) => ({ x, y, w: 100, h: 40 });
  it('on, back, within a column and to itself end at the boxes', () => {
    const a = r(0, 0);
    expect(curve(a, r(300, 100))).toMatchObject({ 0: 100, 1: 20, 6: 300, 7: 120 });
    expect(curve(r(300, 100), a)).toMatchObject({ 0: 300, 6: 100 });
    expect(curve(a, r(0, 200))).toMatchObject({ 0: 100, 6: 100 });
    expect(curve(a, a)).toMatchObject({ 1: 0, 6: 100 });
  });
  it('the nearest one within reach', () => {
    const c = [curve(r(0, 0), r(300, 0)), curve(r(0, 0), r(300, 200))];
    const [x, y] = pointAt(c[1] ?? curve(r(0, 0), r(0, 0)), 0.7);
    expect(nearest(c, x + 1, y + 2, 6)).toBe(1);
    expect(nearest(c, 200, 18, 6)).toBe(0);
    expect(nearest(c, 200, 300, 6)).toBe(-1);
  });
});

describe('unit:sentences, the map', () => {
  const said = (nodes: Record<string, Node>, lines: Parameters<typeof madeCalls>[1]) => {
    const s = saidOf(mapOf(madeCalls(nodes, lines)));
    return s.t === 'look'
      ? [s.box.value?.value, s.box.look, names(s.waits), s.more]
      : s.t === 'calls'
        ? [s.t, s.line.from, s.line.to, s.more]
        : [s.t, s.compared, s.few];
  };
  const slow = { p95_ns: 90e6 };
  const failed = { failed: 0.31 };

  it('the one that fails, and who waits for it, the strongest first', () => {
    expect(
      said(
        { edge: slow, mobile: slow, checkout: slow, payments: slow, fraud: failed, store: {} },
        {
          'edge>checkout': { count: 50 },
          'mobile>checkout': { count: 20 },
          'checkout>payments': {},
          'payments>fraud': { failed: 0.31 },
          'fraud>store': {},
        },
      ),
    ).toEqual(['fraud', 'failed', ['payments', 'checkout', 'edge'], 0]);
  });
  it('nobody waits for a message that was only sent, nor where it isn’t known', () => {
    for (const waited of [{ waited: 0 }, { waited: undefined }])
      expect(said({ a: slow, b: failed }, { 'a>b': waited as never })).toEqual([
        'b',
        'failed',
        [],
        0,
      ]);
  });
  it('failed calls a second count more than a share', () => {
    expect(
      said({ a: { failed: 1, rate: 0.1 }, b: { failed: 0.1, rate: 50 }, c: slow }, {}),
    ).toEqual(['b', 'failed', [], 2]);
  });
  it('only slow ones: the one called most', () => {
    expect(said({ a: slow, b: { ...slow, rate: 9 } }, {})).toEqual(['b', 'slow', [], 1]);
  });
  it('a ring of them has a first, too', () => {
    expect(said({ a: failed, b: slow }, { 'a>b': {}, 'b>a': {} })).toEqual([
      'a',
      'failed',
      ['b'],
      0,
    ]);
  });
  it('nobody is known to have taken calls that fail: whom they may have been to', () => {
    const nodes = {
      a: {},
      b: { untold: { count: 300, failed: 1 } },
      c: { untold: { count: 300, failed: 1 } },
      lost: { value: null, recorded: false, failed: 1, count: 300 },
    };
    const m = mapOf(madeCalls(nodes, { 'a>b': {}, 'a>c': {}, 'a>lost': { failed: 1 } }));
    const s = saidOf(m);
    expect(s.t === 'look' && [s.box.key, names(s.maybe), s.more]).toEqual(['!  ', ['b', 'c'], 0]);
  });
  it('no box stands out, but calls fail: those, the most of them first', () => {
    const lines = {
      'a>b': { failed: 0.3, count: 300, rate: 3 },
      'a>c': { failed: 0.9, count: 100, rate: 0.1 },
      // Too few to speak of.
      'b>c': { failed: 1, count: 9, rate: 9 },
    };
    expect(said({ a: {}, b: {}, c: {} }, lines)).toEqual(['calls', k('a'), k('b'), 1]);
    expect(said({ a: {}, b: {}, c: failed }, lines).slice(0, 2)).toEqual(['c', 'failed']);
  });
  it('nothing stands out: with a day before, without one, and with few calls', () => {
    expect(said({ a: {} }, {})).toEqual(['nothing', true, 0]);
    expect(said({ a: { usual: undefined as never, failed: 1, count: 9 } }, {})).toEqual([
      'nothing',
      false,
      1,
    ]);
  });
});

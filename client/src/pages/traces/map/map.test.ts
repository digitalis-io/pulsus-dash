/**
 * `unit:map-layout` and the map's part of `unit:sentences` (T23-047): which boxes need a look, how they are joined to 60, where
 * they stand, and what the map says of them.
 */
import { describe, expect, it } from 'vitest';
import type { Calls, Groups, TraceAttribute } from '../../../api/traces';
import { madeCalls } from '../../../test/madeCalls';
import cases from '../../../../../wire/fixtures/trace-tiers/tiers.json';
import { around, beside, mapOf, type MapBox, type MapData } from './boxes';
import { curve, nearest, pointAt } from './curves';
import { fold, MOST_BOXES, secondBy, secondOf, type Second } from './fold';
import { Joined } from './join';
import { columnsOf, placed, placesOf, withGone } from './layout';
import { saidOf } from './said';
import { needOf } from '../needs';
import { tiersOf } from './tiers';
import { saidWords } from './words';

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
    [
      'over 5 %, as the day before',
      { failed: 0.3, usual: { ...usual, failed: 0.3 } },
      'failed',
      false,
    ],
    ['all fail, as the day before', { failed: 1, usual: { ...usual, failed: 1 } }, 'failed', false],
    [
      'all fail; the day before one of one',
      { failed: 1, count: 5000, usual: { ...usual, failed: 1, count: 1 } },
      'failed',
      false,
    ],
    ['of 99 calls', { failed: 1, count: 99 }, null, true],
    ['of 100 calls', { failed: 1, count: 100 }, 'failed', false],
    ['1.5 times the usual', { p95_ns: 15e6 }, null, false],
    ['over it', { p95_ns: 15.1e6 }, 'slow', false],
    ['the same of 99 calls', { p95_ns: 15.1e6, count: 99 }, null, false],
    ['and a usual of 99', { p95_ns: 15.1e6, usual: { ...usual, count: 99 } }, null, false],
    ['and one of 100', { p95_ns: 15.1e6, usual: { ...usual, count: 100 } }, 'slow', false],
    ['from 3 to 7.9 ms', { p95_ns: 7.9e6, usual: { ...usual, p95_ns: 3e6 } }, null, false],
    ['from 1 to 6 ms', { p95_ns: 6e6, usual: { ...usual, p95_ns: 1e6 } }, 'slow', false],
  ])('what needs a look: %s', (_, n, look, few) => {
    expect(one(n)).toMatchObject({ look, few });
  });

  it('what only the callers see fail is told', () => {
    const calls = (failed: number, count = 200) =>
      mapOf(
        madeCalls({ a: {}, b: {}, c: {} }, { 'a>b': { failed, count }, 'c>b': { count: 200 } }),
      ).boxes.map((x) => x.seen);
    expect(calls(0.5)).toEqual([null, { share: 0.25, count: 400 }, null]);
    expect(calls(0.1)).toEqual([null, null, null]);
    // Where it says so itself, that is enough.
    const own = madeCalls({ a: {}, b: { failed: 0.4 } }, { 'a>b': { failed: 0.5 } });
    expect(mapOf(own).boxes[1]).toMatchObject({ look: 'failed', seen: null });
    // Of few calls it is told all the same: they may be all that it got.
    const few = madeCalls({ a: {}, b: {} }, { 'a>b': { failed: 1, count: 99 } });
    expect(mapOf(few).boxes[1]).toMatchObject({ look: null, seen: { share: 1, count: 99 } });
    // And beside what makes it need a look.
    const slow = madeCalls({ a: {}, b: { p95_ns: 90e6 } }, { 'a>b': { failed: 0.5 } });
    expect(mapOf(slow).boxes[1]).toMatchObject({ look: 'slow', seen: { share: 0.5 } });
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

  it('a box that belongs elsewhere moves after three answers, and one that is gone goes after as many', () => {
    const first = mapOf(madeCalls({ a: {}, b: {}, c: {} }, { 'a>b': {}, 'a>c': {} }));
    const next = mapOf(madeCalls({ a: {}, b: {} }, { 'a>b': {} }));
    const far = {
      ...next,
      boxes: next.boxes.map((b) => (b.key === k('b') ? { ...b, tier: 2 } : b)),
    };
    let places = placesOf(columnsOf(first));
    let boxes = first.boxes;
    const seen: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      const data = withGone(far, boxes, MOST_BOXES);
      const columns = columnsOf(data, places);
      // Choosing something in between is no answer.
      places = placesOf(columns, places);
      places = placesOf(columnsOf(data, places, false), places, false);
      boxes = data.boxes;
      seen.push([
        data.boxes.length,
        columns.find((c) => c.boxes.some((b) => b.key === k('b')))?.tier,
      ]);
    }
    expect(seen).toEqual([
      [3, 1],
      [3, 1],
      [2, 2],
      [2, 2],
    ]);
  });

  it('one that is gone stays while it is chosen', () => {
    const first = mapOf(madeCalls({ a: {}, b: {} }, { 'a>b': {} }));
    const now = mapOf(madeCalls({ a: {} }, {}));
    let { boxes } = first;
    for (let i = 0; i < 9; i++) ({ boxes } = withGone(now, boxes, MOST_BOXES, k('b')));
    expect(names(boxes)).toEqual(['a', 'b']);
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

const given = (by: TraceAttribute, rows: Groups['rows']): Second => ({
  by,
  of: secondOf(rows),
  failed: false,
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
  const second = given(
    service,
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

  it('a box of which it isn’t known what joins it isn’t said to have none', () => {
    const of = new Map([...second.of].filter(([key]) => !/p7.$/.test(key)));
    of.set('string p11', null);
    const f = fold(mapOf(pods()), { ...second, of }, []);
    const none = f.boxes.find((b) => b.joined?.t === 'value' && b.joined.value === null);
    // One alone stays as it is.
    expect(none).toBeUndefined();
    expect(box(f, 'p11').of).toEqual([]);
    const far = f.boxes.filter((b) => b.joined?.t === 'tier').flatMap((b) => names(b.of));
    expect(far).toHaveLength(10);
    expect(far.every((n) => /^p7.$/.test(n))).toBe(true);
  });

  it('how many of them fail is by how often each is called', () => {
    const nodes: Record<string, Node> = Object.fromEntries(
      Array.from({ length: 61 }, (_, i) => [`n${String(i)}`, { count: 10, rate: 1 }]),
    );
    // All calls of one were counted, and of the others a sample.
    nodes['n0'] = { failed: 0.04, count: 1e6, rate: 1 };
    const [all] = fold(mapOf(madeCalls(nodes, {})), null, []).boxes;
    expect(all?.failed).toBeCloseTo(0.04 / 61);
  });

  it('whether calls were waited for is told of those of which it is known', () => {
    const nodes = Object.fromEntries(
      Array.from({ length: 61 }, (_, i) => [`n${String(i)}`, { tier: i === 0 ? 0 : 1 }]),
    );
    const f = fold(
      mapOf(
        madeCalls(nodes, {
          'n0>n1': { count: 10, waited: 1 },
          'n0>n2': { count: 90, waited: undefined as never },
          'n0>n3': { count: 10, waited: 0 },
        }),
      ),
      null,
      [],
    );
    expect(f.lines).toEqual([expect.objectContaining({ count: 110, waited: 0.5 })]);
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
    const many = given(
      service,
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
        'n0>n1': { count: 30, rate: 3, failed: 0.04, waited: 1 },
        'n0>n2': { count: 10, rate: 1, waited: 0 },
        'n1>n2': {},
      }),
    );
    const f = fold(m, null, []);
    expect(f.boxes.map((b) => b.of.length).sort()).toEqual([0, 60]);
    expect(f.lines).toEqual([
      expect.objectContaining({ from: k('n0'), count: 40, rate: 4, failed: 0.03, waited: 0.75 }),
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
        : s.t === 'seen'
          ? [s.t, s.box.key, s.more]
          : [s.t, s.few, s.lines, s.maybe];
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
    ).toEqual(['fraud', 'failed', ['payments', 'checkout', 'edge'], 1]);
  });
  it('nobody waits for a message that was only sent, nor where it isn’t known', () => {
    for (const waited of [{ waited: 0 }, { waited: undefined }])
      expect(said({ a: slow, b: failed }, { 'a>b': waited as never })).toEqual([
        'b',
        'failed',
        [],
        1,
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
  // By hand, with the wanted words: the random test has the rule's own limits.
  const words = (nodes: Record<string, Node>, lines: Parameters<typeof madeCalls>[1]) =>
    saidWords(saidOf(mapOf(madeCalls(nodes, lines))), { scope: 'resource', key: 'service.name' });
  it('one call of which it isn’t known who was called accuses nobody of what callers record of others', () => {
    const of = (untold?: Node['untold']) =>
      words(
        { a: {}, b: { failed: 0, ...(untold === undefined ? {} : { untold }) } },
        { 'a>b': { count: 400, failed: 0.12 } },
      );
    expect(of()).toBe('12 % of the calls from a to b fail, by what a records.');
    expect(of({ count: 1, failed: 1 })).toBe(of());
    expect(of({ count: 100, failed: 1 })).toMatch(/^Up to 20 % of the calls to b fail/);
  });
  it('what is a little slow doesn’t silence what is lost for its callers', () => {
    const m = words(
      { a: {}, cart: { p95_ns: 30e6, usual: { count: 500, failed: 0, p95_ns: 18e6 } }, fraud: {} },
      { 'a>cart': {}, 'a>fraud': { count: 300, failed: 1 } },
    );
    expect(m).toBe(
      'cart takes 30 ms, 1.7 × usual. 100 % of the calls to fraud fail, by what its callers record.',
    );
  });
  it('13 times as long needs a look, however short; a little longer of next to nothing doesn’t', () => {
    const at = (now: number, was: number) =>
      needOf({ count: 500, failed: 0, p95: now }, { count: 500, failed: 0, p95: was });
    expect(at(5.2e6, 0.4e6)).toMatchObject({ isSlow: true, isUsual: false });
    expect(at(1.6e6, 1e6)).toMatchObject({ isSlow: false, isUsual: false });
    expect(at(1.4e6, 1e6)).toMatchObject({ isSlow: false, isUsual: true });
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
  it('nothing stands out, but what does in few calls is said', () => {
    expect(said({ a: {} }, {})).toEqual(['nothing', 0, 0, 0]);
    expect(said({ a: { failed: 1, count: 9 } }, {})).toEqual(['nothing', 1, 0, 0]);
    // Only its callers say so.
    expect(said({ a: {}, b: {} }, { 'a>b': { failed: 1, count: 99 } })).toEqual([
      'nothing',
      1,
      1,
      0,
    ]);
    // Of many calls to it those of one caller are few.
    expect(
      said({ a: {}, b: {}, c: {} }, { 'a>c': { failed: 0.9, count: 9 }, 'b>c': { count: 900 } }),
    ).toEqual(['nothing', 0, 1, 0]);
    expect(said({ a: { untold: { count: 9, failed: 1 } } }, {})).toEqual(['nothing', 0, 0, 1]);
  });
  it('the calls of no one caller are enough, but all together are', () => {
    const some = { failed: 0.5, count: 60 };
    expect(said({ a: {}, b: {}, c: {} }, { 'a>c': some, 'b>c': some })).toEqual([
      'seen',
      k('c'),
      0,
    ]);
  });
  it('all that it doesn’t name are counted', () => {
    expect(
      said(
        { a: slow, c: { failed: 0.3, rate: 0.1 }, b: { failed: 0.5 } },
        { 'a>b': {}, 'c>b': { count: 9 } },
      ),
    ).toEqual(['b', 'failed', ['a'], 1]);
  });
  it('what fails is named before what is slow, though it calls that', () => {
    expect(said({ a: { failed: 1 }, b: slow }, { 'a>b': {} })).toEqual(['a', 'failed', [], 1]);
  });
});

describe('unit:map-layout, what joins many boxes', () => {
  const value = (v: string) => ({ type: 'string' as const, value: v });
  const nodes = madeCalls(
    Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`p${String(i)}`, {}])),
    {},
  ).nodes;
  const POD = { scope: 'resource', key: 'pod' } as const;
  const whole = { truncated: false, warnings: [], infos: [] };
  /** Each value is mostly in `most`, and in some others; 500 rows at most, as the server answers. */
  const read = async (each: number, isStopped: (query: string) => boolean) => {
    const asked: string[] = [];
    const joined = new Joined();
    const got = await joined.read(
      POD,
      nodes,
      {
        splits: () =>
          Promise.resolve({
            items: [
              { attribute: { scope: 'resource', key: 'house' }, values: 9, coverage: 1, score: 1 },
            ],
            traces: 9,
            completeness: whole,
          }),
        groups: (query) => {
          asked.push(query);
          const names = nodes.flatMap((n) => n.value?.value ?? []);
          const all = names
            .filter((n) => query === '{ }' || query.includes(`"${n}"`))
            .flatMap((n) =>
              Array.from({ length: each }, (_, k) => ({
                values: [value(n), value(k === 0 ? 'most' : `h${String(k)}`)],
                count: 10_000 - 100 * names.indexOf(n) - k,
                failed: 0,
                p50_ns: 1,
                p95_ns: 1,
              })),
            );
          return Promise.resolve({
            rows: all.slice(0, 500),
            stopped: isStopped(query),
            completeness: whole,
          });
        },
      },
      new AbortController().signal,
    );
    return { got, asked };
  };

  it('asks again for those that an answer of 500 rows had no room for', async () => {
    // 30 rows each: an answer has room for 17 of the 70.
    const { got, asked } = await read(30, () => false);
    expect([asked.length, got?.failed]).toEqual([6, false]);
    expect([...(got?.of.values() ?? [])].map((v) => v?.value)).toEqual(Array(70).fill('most'));
    // Without end it doesn't: what isn't known is said.
    const few = await read(200, () => false);
    expect([few.asked.length, few.got?.failed, few.got?.of.size]).toEqual([6, true, 18]);
  });

  it('a count that stopped early tells nothing: asked by name, or said', async () => {
    const some = await read(2, (q) => q === '{ }');
    expect([some.asked.length, some.got?.failed, some.got?.of.size]).toEqual([2, false, 70]);
    const none = await read(2, () => true);
    expect([none.got?.failed, none.got?.of.size]).toEqual([true, 0]);
  });
});

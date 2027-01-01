/**
 * `prop:map-truth` (T23-047): thousands of made-up small answers, with what is down, slow, called seldom, without a day before or
 * with a bad one, failing for its callers only, or maybe called: what the sentence, the boxes, the list, the table, joined boxes and the
 * map after reads that failed say is held against one plain account of what is true.
 */
import { describe, expect, it } from 'vitest';
import type { Calls, Groups, TraceAttribute, TraceValue } from '../../../api/traces';
import { mulberry32 } from '../../../test/random';
import { mapOf, type MapBox, type MapData } from './boxes';
import { fold, MOST_BOXES, textOf } from './fold';
import { asksFor, Joined } from './join';
import { columnsOf, placed, placesOf, withGone } from './layout';
import { boxCells } from './MapTable';
import { saidOf } from './said';
import { specOf, standingOf } from './scene';
import { partOf } from './Side';
import { percent, saidWords, stateParts, stateWords } from './words';

const ROUNDS = 4000;
/** Those that once failed are always among them. */
const KEPT: readonly number[] = [];
const SEEDS = [...KEPT, ...Array.from({ length: ROUNDS }, (_, i) => i + 1)];

type Node = Calls['nodes'][number];
type Call = Calls['calls'][number];
type Random = () => number;
const BY: TraceAttribute = { scope: 'resource', key: 'place' };
const OTHER: TraceAttribute = { scope: 'resource', key: 'house' };
const text = (value: string): TraceValue => ({ type: 'string', value });
const pick = <T>(r: Random, of: readonly [T, ...T[]]): T =>
  of[Math.floor(r() * of.length)] ?? of[0];

const share = (r: Random): number => pick(r, [0, 0, 0, 0.01, 0.05, 0.051, 0.12, 0.3, 0.6, 1]);
const often = (r: Random): number => pick(r, [1, 9, 60, 99, 100, 101, 400, 5000]);
const long = (r: Random): number | null =>
  pick(r, [1e6, 1.6e6, 10e6, 10e6, 15e6, 16e6, 900e6, null]);

function anyAnswer(r: Random, n = 1 + Math.floor(r() * 7)): Calls {
  const nodes = Array.from({ length: n }, (_, id): Node => {
    const count = often(r);
    const recorded = r() < 0.85;
    const hasUsual = recorded && r() < 0.7;
    return {
      id,
      value: !recorded && r() < 0.5 ? null : text(`p${String(id)}`),
      ...(recorded ? {} : { attribute: { scope: 'span', key: 'to' } }),
      tier: r() < 0.1 ? null : id,
      count,
      rate: r() < 0.1 ? null : count / 60,
      failed: share(r),
      p95_ns: long(r),
      ...(hasUsual ? { usual: { count: often(r), failed: share(r), p95_ns: long(r) } } : {}),
      ...(r() < 0.25 ? { untold: { count: often(r), failed: share(r) } } : {}),
      recorded,
    };
  });
  // Only one has no name.
  const unnamed = nodes.filter((x) => x.value === null);
  unnamed.slice(1).forEach((x) => (x.value = text(`p${String(x.id)}`)));
  const calls = nodes.flatMap((a) =>
    nodes.flatMap((b): Call[] =>
      r() < 1.4 / n
        ? [
            {
              from: a.id,
              to: b.id,
              count: often(r),
              rate: r() < 0.1 ? null : r() * 9,
              failed: share(r),
              ...(r() < 0.2 ? {} : { waited: pick(r, [0, 0.4, 1, 1]) }),
            },
          ]
        : [],
    ),
  );
  return {
    nodes,
    calls,
    traces: 1000,
    completeness: { truncated: false, warnings: [], infos: [] },
  };
}

/** What is true of a place, from the answer alone, as somebody would work it out by hand. */
function truthOf(a: Calls, n: Node) {
  const into = a.calls.filter((c) => c.to === n.id);
  const all = into.reduce((s, c) => s + (c.count ?? 0), 0);
  const lost = into.reduce((s, c) => s + (c.count ?? 0) * c.failed, 0);
  const u = n.untold ?? { count: 0, failed: 0 };
  const [now, was] = [n.p95_ns, n.usual?.p95_ns ?? null];
  const fails = n.failed > 0.05;
  const slow =
    n.count >= 100 &&
    (n.usual?.count ?? 0) >= 100 &&
    now !== null &&
    was !== null &&
    now > 1.5 * was &&
    (now >= 3 * was || now - was >= 5e6);
  const callers = all === 0 ? 0 : lost / all;
  const forCallers = callers > 0.05 && callers >= 2 * n.failed;
  const may = u.count > 0 && u.failed > 0;
  const most = all + u.count === 0 ? 0 : (u.count * u.failed) / (all + u.count);
  const surely = fails && n.count >= 100;
  return {
    fails,
    slow,
    forCallers,
    callers,
    may,
    most,
    surely,
    manyCallers: all >= 100,
    needs: surely || slow || (may && most > 0.05 && all + u.count >= 100),
  };
}
type Truth = ReturnType<typeof truthOf>;
const isWell = (t: Truth): boolean => !t.fails && !t.slow && !t.forCallers && !t.may;

/** The words against a place, in any order. That one that fails is slow, too, stands with its numbers alone. */
const against = (n: Node, t: Truth): string[] =>
  [
    t.fails ? `${percent(n.failed)} % failed` : '',
    t.slow && !t.surely ? '× usual' : '',
    t.forCallers ? `${percent(t.callers)} % fail for callers` : '',
    t.may ? `${percent(t.most)} % may fail` : '',
  ]
    .filter((x) => x !== '')
    .sort();
const spoken = (b: MapBox): string[] =>
  stateParts(b)
    .map((x) => (x.endsWith('× usual') ? '× usual' : x))
    .sort();

const nameIn = (n: Node): string => n.value?.value ?? 'not recorded';

/** Each box of an answer, with the place it is of. */
function each(a: Calls, m: MapData, f: (n: Node, t: Truth, b: MapBox) => void): void {
  a.nodes.forEach((n, i) => {
    const b = m.boxes[i];
    if (b === undefined) throw new Error('a place has no box');
    f(n, truthOf(a, n), b);
  });
}

describe('prop:map-truth', () => {
  it('the boxes, the list and the table say what is wrong with each, and nothing else', () => {
    for (const seed of SEEDS) {
      const a = anyAnswer(mulberry32(seed));
      each(a, mapOf(a), (n, t, b) => {
        const at = `seed ${String(seed)}, ${nameIn(n)}`;
        expect(spoken(b), at).toEqual(against(n, t));
        expect(b.look !== null, at).toBe(t.needs);
        const part = t.needs
          ? 'failed'
          : t.forCallers
            ? 'seen'
            : t.fails
              ? 'few'
              : t.may
                ? 'maybe'
                : null;
        expect(partOf(b), at).toBe(part);
        const cells = boxCells(b, BY);
        for (const w of against(n, t)) expect(cells.at(-1), at).toContain(w);
        if (isWell(t)) expect(cells.at(-1), at).toBe(n.recorded ? '' : 'records nothing itself');
        expect(cells[3], at).toBe(`${percent(n.failed)} %`);
        if (t.slow) expect(cells[6], at).toMatch(/ × usual$/);
      });
    }
  });

  it('standing, each name says the same, and what is wrong is never hidden', () => {
    for (const seed of SEEDS.slice(0, KEPT.length + 1000)) {
      const a = anyAnswer(mulberry32(seed));
      const m = mapOf(a);
      const columns = columnsOf(m);
      const at = placed(columns, 900, 600);
      const standing = standingOf(columns, m.lines, at, 900, 'dark');
      const { labels } = specOf(standing, {
        columns,
        at,
        sight: { x: 0, y: 0, w: 900, h: 600 },
        pose: 'stand',
        title: '',
        nameOf: (b) => b.key,
        stateOf: stateWords,
        bright: null,
        chosen: null,
      });
      each(a, m, (n, t, b) => {
        const label = labels.find((l) => l.text === b.key);
        const where = `seed ${String(seed)}, ${nameIn(n)}`;
        expect(label?.keep, where).toBe(!isWell(t));
        for (const w of against(n, t)) expect(label?.sub, where).toContain(w);
        if (isWell(t)) expect(label?.sub, where).toBeUndefined();
      });
    }
  });

  it('the sentence names what fails first, counts the others, and is calm only when all is well', () => {
    for (const seed of SEEDS) {
      const a = anyAnswer(mulberry32(seed));
      const at = `seed ${String(seed)}`;
      const s = saidOf(mapOf(a));
      const words = saidWords(s, BY);
      const all = a.nodes.map((n) => ({ n, t: truthOf(a, n) }));
      const needy = all.filter(({ t }) => t.needs);
      const bad = a.calls.filter((c) => c.failed > 0.05);
      expect(words === 'Nothing stands out.', at).toBe(
        all.every(({ t }) => isWell(t)) && bad.length === 0,
      );
      const isCalm =
        needy.length === 0 &&
        !bad.some((c) => (c.count ?? 0) >= 100) &&
        !all.some(({ t }) => t.forCallers && t.manyCallers);
      expect(words.startsWith('Nothing stands out'), at).toBe(isCalm);
      if (needy.length === 0) continue;
      if (s.t !== 'look') throw new Error(`${at}: ${words}`);
      const of = (b: MapBox) =>
        all.find(({ n }) => nameIn(n) === (b.value?.value ?? 'not recorded'));
      const first = of(s.box);
      expect(first?.t.needs, at).toBe(true);
      if (needy.some(({ t }) => t.surely)) expect(first?.t.surely, at).toBe(true);
      const named = new Set([s.box, ...s.waits, ...s.maybe].filter((b) => of(b)?.t.needs));
      expect(named.size + s.more, at).toBe(needy.length);
      // Who is said to wait does, for the one before.
      [s.box, ...s.waits].reduce((to, from) => {
        const call = a.calls.find((c) => c.from === of(from)?.n.id && c.to === of(to)?.n.id);
        expect(call?.waited ?? 0, at).toBeGreaterThan(0);
        return from;
      });
    }
  });

  it('joined, no trouble is lost and no call, and nobody is said to have none of what isn’t known', () => {
    for (const seed of SEEDS.slice(0, KEPT.length + 1500)) {
      const r = mulberry32(seed);
      const a = anyAnswer(r, 20 + Math.floor(r() * 12));
      const at = `seed ${String(seed)}`;
      const m = mapOf(a);
      const told = new Map<string, TraceValue | null>();
      for (const n of a.nodes)
        if (r() < 0.8) told.set(textOf(n.value), r() < 0.2 ? null : text(pick(r, ['x', 'y', 'z'])));
      const second = pick(r, [null, { by: OTHER, of: told, failed: false }]);
      const f = fold(m, second, [], new Set(), 18);
      expect(f.boxes.length, at).toBeLessThanOrEqual(18);
      const inside = f.boxes.flatMap((b) => (b.of.length === 0 ? [b.key] : b.of.map((x) => x.key)));
      expect(inside.sort(), at).toEqual(m.boxes.map((b) => b.key).sort());
      each(a, m, (n, t, b) => {
        const own = f.boxes.find((x) => x.key === b.key || x.of.some((y) => y.key === b.key));
        if (own === undefined) throw new Error(at);
        if (t.needs) expect(own.look, at).not.toBeNull();
        if (!isWell(t)) expect(stateParts(own).length, at).toBeGreaterThan(0);
        if (own.joined?.t === 'value')
          expect(textOf(own.joined.value), at).toBe(textOf(told.get(textOf(n.value))));
      });
      for (const b of f.boxes) {
        if (b.of.length === 0) continue;
        const look = a.nodes.filter(
          (n, i) => truthOf(a, n).needs && b.of.some((x) => x.key === m.boxes[i]?.key),
        ).length;
        const said = stateParts(b).find((x) => /needs? a look$/.test(x));
        expect(said === undefined ? 0 : parseInt(said, 10), at).toBe(look);
      }
      const home = new Map(
        f.boxes.flatMap((b) => [b, ...b.of].map((x) => [x.key, b.key] as const)),
      );
      const within = (l: { from: string; to: string }): boolean =>
        home.get(l.from) === home.get(l.to) && (home.get(l.from) ?? '').startsWith('+');
      const sum = (of: MapData['lines']): number => of.reduce((s, l) => s + l.count * l.failed, 0);
      expect(sum(f.lines), at).toBeCloseTo(sum(m.lines.filter((l) => !within(l))), 6);
    }
  });

  it('reads that fail join nothing by something else, and say so; what was known stays', async () => {
    for (const seed of SEEDS.slice(0, KEPT.length + 400)) {
      const r = mulberry32(seed);
      const at = `seed ${String(seed)}`;
      const house = new Map<string, TraceValue | null>();
      const pool = anyAnswer(r, 90).nodes;
      for (const n of pool)
        house.set(textOf(n.value), r() < 0.1 ? null : text(pick(r, ['x', 'y'])));
      const joined = new Joined();
      const signal = new AbortController().signal;
      let was = new Map<string, TraceValue | null>();
      for (let answer = 0; answer < 4; answer++) {
        const nodes = pool.filter(() => r() < 0.85);
        let failed = 0;
        let asked = 0;
        const maybe = <T>(value: () => T): Promise<T> => {
          asked++;
          if (r() >= 0.4) return Promise.resolve(value());
          failed++;
          return Promise.reject(new Error('busy'));
        };
        const isWhole = r() < 0.5;
        const got = await joined.read(
          BY,
          nodes,
          {
            splits: () =>
              maybe(() => ({
                items: [{ attribute: OTHER, values: 3, coverage: 1, score: 1 }],
                traces: 9,
                completeness: { truncated: false, warnings: [], infos: [] },
              })),
            groups: (query) =>
              maybe((): Groups => {
                if (query === '{ }' && !isWhole) throw new Error('too many values');
                return {
                  rows: pool
                    .filter((n) => query === '{ }' || query.includes(`"${n.value?.value ?? ''}"`))
                    .map((n) => ({
                      values: [n.value, house.get(textOf(n.value)) ?? null],
                      count: 1,
                      failed: 0,
                      p50_ns: 1,
                      p95_ns: 1,
                    })),
                  stopped: false,
                  completeness: { truncated: false, warnings: [], infos: [] },
                };
              }),
          },
          signal,
        );
        if (nodes.length <= MOST_BOXES) {
          expect([got, asked], at).toEqual([null, 0]);
          continue;
        }
        if (got === null) throw new Error(at);
        for (const [key, v] of got.of) expect(v, at).toEqual(house.get(key));
        for (const [key, v] of was) expect(got.of.get(key), at).toEqual(v);
        const unknown = nodes.filter(
          (n) => n.recorded && n.value !== null && !got.of.has(textOf(n.value)),
        );
        expect(got.failed, at).toBe(unknown.length > 0);
        if (failed === 0 && isWhole) expect(unknown, at).toEqual([]);
        was = new Map(got.of);
        // Nothing that is known is asked for again.
        if (unknown.length === 0) {
          asked = 0;
          await joined.read(BY, nodes, { splits: never, groups: never }, signal);
          expect(asked, at).toBe(0);
        }
      }
    }
  });

  it('each refresh leaves every box in one column, and none for longer than three answers in a wrong one', () => {
    for (const seed of SEEDS.slice(0, KEPT.length + 1000)) {
      const r = mulberry32(seed);
      let places = placesOf([]);
      let boxes: readonly MapBox[] = [];
      const wrong = new Map<string, number>();
      for (let i = 0; i < 7; i++) {
        const data = withGone(mapOf(anyAnswer(r)), boxes, MOST_BOXES);
        const columns = columnsOf(data, places);
        places = placesOf(columns, places);
        boxes = data.boxes;
        const at = `seed ${String(seed)}`;
        const all = columns.flatMap((c) => c.boxes);
        expect(all.map((b) => b.key).sort(), at).toEqual(boxes.map((b) => b.key).sort());
        for (const c of columns)
          for (const b of c.boxes) {
            const isOff = !b.gone && c.tier !== (b.tier === null ? null : Math.min(5, b.tier));
            wrong.set(b.key, isOff ? (wrong.get(b.key) ?? 0) + 1 : 0);
            expect(wrong.get(b.key), at).toBeLessThan(3);
            expect(b.away, at).toBeLessThan(3);
          }
      }
    }
  });

  it('queries for many values fit into a read, and have each of them once', () => {
    const values = Array.from({ length: 500 }, (_, i) =>
      text(`a "quoted" place ${String(i)} 場所`),
    );
    const asks = asksFor(BY, values);
    expect(asks.flatMap((a) => a.values)).toEqual(values);
    for (const a of asks) expect(encodeURIComponent(a.query).length).toBeLessThan(7168);
  });
});
const never = (): Promise<never> => Promise.reject(new Error('asked again'));

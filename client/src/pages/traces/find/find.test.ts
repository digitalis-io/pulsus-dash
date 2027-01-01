/**
 * `unit:traces-find` (SRF-040, SRF-084, T23-047): the picture as numbers, what the list says of its rows, what the page asks
 * for a query and what a press makes of it, and what the box takes.
 */
import { describe, expect, it } from 'vitest';
import type {
  Groups,
  TraceAttribute,
  TraceSummary,
  TracesAnswer,
  TraceValue,
} from '../../../api/traces';
import type { TraceSelected } from '../../../state/tracesParams';
import { apply } from '../../../traces/query/edit';
import { readQuery, type Reading } from '../../../traces/query/read';
import {
  answersText,
  asked,
  chosenOf,
  cleaned,
  isOfRequests,
  leftOut,
  listText,
  pictureText,
  pressEdit,
  roundly,
  searchText,
  START,
  uncounted,
} from './asks';
import {
  countAt,
  countIn,
  countOf,
  decadesOf,
  gridOfSeries,
  gridOfTraces,
  isInside,
  rowBounds,
  selectionOf,
  slowest,
  timeOf,
} from './bucketGrid';
import { listOf } from './needsLook';
import { leastOf } from './slowest';
import { typedAs } from './typed';

const HALL: TraceAttribute = { scope: 'resource', key: 'hall' };
const text = (value: string) => ({ type: 'string', value }) as const;
const FROM = 1_800_000_000_000;
const MIN = 60_000;
const GHZ = 2 ** 30;

const frame = (seconds: number, values: number[]) => ({
  key: '0000000000000001',
  labels: { __bucket: String(seconds) },
  timestamps: values.map((_, i) => FROM + i * MIN),
  values,
});
const series = (...frames: ReturnType<typeof frame>[]) =>
  ({
    kind: 'series',
    planned: { query: '', expanded: '', bytes: 0, step_ms: MIN },
    start: FROM,
    end: FROM + 4 * MIN,
    step: MIN,
    frames,
    completeness: { truncated: false, warnings: [], infos: [] },
  }) as Extract<TracesAnswer, { kind: 'series' }>;

describe('unit:traces-grid', () => {
  const t = { from: FROM, to: FROM + 4 * MIN, step: MIN };
  // The sample at the beginning is about the minute before it.
  const g = gridOfSeries(
    series(frame(GHZ / 1e9, [9, 1, 2, 3, 4]), frame((4 * GHZ) / 1e9, [0, 0, 0, 0, 5])),
    t,
  );

  it('a sample is about the step before it, and what lies outside the time is not counted', () => {
    expect([g.columns, g.rows, g.total, g.most]).toEqual([4, 3, 15, 5]);
    expect([0, 1, 2, 3].map((c) => countAt(g, { c, r: 0 }))).toEqual([1, 2, 3, 4]);
    expect(countAt(g, { c: 3, r: 2 })).toBe(5);
    expect(rowBounds(g, 0)).toEqual([GHZ / 2, GHZ]);
    expect(decadesOf(g)).toEqual([7, 10]);
  });

  it('a selection snaps to cells, whichever corner comes first, and counts what is in it', () => {
    const s = selectionOf(g, { c: 3, r: 2 }, { c: 2, r: 0 });
    expect(s).toEqual({ from: FROM + 2 * MIN, to: FROM + 4 * MIN, min: GHZ / 2, max: 4 * GHZ });
    expect(countIn(g, s)).toBe(12);
    expect(isInside(g, s, { c: 1, r: 0 })).toBe(false);
  });

  it('the slowest are the rows from the top that hold so many', () => {
    expect(slowest(g, 5)).toMatchObject({ min: 2 * GHZ, max: 4 * GHZ, from: FROM });
    expect(slowest(g, 6)).toMatchObject({ min: GHZ / 2 });
    expect(slowest(g, 1000)).toMatchObject({ min: GHZ / 2 });
    expect(slowest(gridOfTraces([], t), 5)).toBeNull();
    // Within a selection: its time, and not what is above it.
    const within = { from: FROM, to: FROM + 2 * MIN, min: 0, max: 2 * GHZ };
    expect(slowest(g, 1, within)).toEqual({ ...within, min: GHZ / 2 });
  });

  it('what a selection holds is known for whole cells of this time alone', () => {
    const sel = { from: FROM, to: FROM + 4 * MIN, min: 2 * GHZ, max: 4 * GHZ };
    expect(countOf(g, sel)).toBe(5);
    expect(countOf(g, { ...sel, min: 3 * GHZ })).toBeNull();
    expect(countOf(g, { ...sel, from: FROM - MIN })).toBeNull();
    // A cell without any may be cut.
    expect(countOf(g, { ...sel, from: FROM + 1.5 * MIN })).toBe(5);
  });

  describe('the duration above which the slowest are', () => {
    /** So many above each duration, as a source would count them. */
    const search = async (above: (ns: number) => number, high = 0) => {
      let reads = 0;
      const ns = await leastOf({ ns: GHZ, n: above(GHZ) }, { ns: 2 * GHZ, n: high }, (x) => {
        reads += 1;
        return Promise.resolve(above(x));
      });
      return { ns, n: ns === null ? null : above(ns), reads };
    };

    const few = (n: number) => (x: number) => Math.round(n * (x / GHZ) ** -Math.log2(n / 20));
    it.each([
      ['fewer the longer, as it mostly is', few(1e7), 20, 2],
      ['a few more than fit', few(991), 20, 2],
      ['evenly spread up to an end', (x: number) => Math.round((1e5 * (2 * GHZ - x)) / GHZ), 0, 9],
    ])('%s: some that fit into one search, in few reads', async (_, above, high, most) => {
      const own = await search(above, high);
      expect(own.n).toBeGreaterThanOrEqual(50);
      expect(own.n).toBeLessThanOrEqual(990);
      expect(own.reads).toBeLessThanOrEqual(most);
    });

    it('so many that took equally long that none fit: the few above them, or nobody can tell', async () => {
      expect((await search((ns) => (ns < 1.5 * GHZ ? 5000 : 7), 3)).n).toBe(7);
      expect((await search((ns) => (ns < 2 * GHZ ? 5000 : 0))).ns).toBeNull();
    });
  });

  it('traces of a search stand in the same rows, the shortest together', () => {
    const at = (ms: number, ns: number) =>
      ({ start_ns: `${String(FROM + ms)}000000`, duration_ns: ns }) as TraceSummary;
    const own = gridOfTraces([at(0, GHZ), at(MIN, GHZ + 1), at(5 * MIN, 1), at(1, 0)], t);
    expect(own.total).toBe(3);
    expect(rowBounds(own, 0)).toEqual([0, 1024]);
    expect(countAt(own, { c: 0, r: 20 })).toBe(1);
    expect(countAt(own, { c: 1, r: 21 })).toBe(1);
  });

  it('cells are wide enough to be pressed, and columns are whole', () => {
    expect(timeOf(FROM + 1, FROM + 60 * MIN, 1000)).toEqual({
      from: FROM,
      to: FROM + 60 * MIN,
      step: MIN,
    });
    expect(timeOf(FROM, FROM + 60 * MIN, 330).step).toBe(MIN);
    expect(timeOf(FROM, FROM + 60 * MIN, 250).step).toBe(5 * MIN);
    expect(timeOf(FROM, FROM + 180 * MIN, 1000).step).toBe(5 * MIN);
  });
});

describe('unit:traces-needs-look', () => {
  type Row = Groups['rows'][number];
  const row = (name: string, count: number, failed: number, p95: number): Row => ({
    values: [text(name)],
    count,
    failed,
    p50_ns: p95 / 2,
    p95_ns: p95,
  });
  const names = (rows: Row[], before: Row[] | null) => {
    const { look, rest } = listOf(rows, before);
    return [look, rest].map((l) => l.map((r) => r.value?.value));
  };

  it('over 5 % failed, as before or not, or over 1.5 times as slow, from 100 steps on', () => {
    const before = ['a', 'b', 'c', 'd', 'e'].map((n) => row(n, 1000, n === 'd' ? 79 : 0, 100e6));
    expect(
      names(
        [
          row('a', 1000, 51, 100e6),
          row('b', 1000, 50, 150e6),
          row('c', 1000, 0, 151e6),
          row('d', 1000, 79, 100e6),
          row('e', 99, 99, 900e6),
        ],
        before,
      ),
    ).toEqual([
      ['d', 'a', 'c'],
      ['b', 'e'],
    ]);
  });

  it('what fails always needs a look, and a few ms more never do', () => {
    expect(
      names(
        [row('a', 5000, 5000, 1e6), row('b', 5000, 0, 1.6e6)],
        [row('a', 5000, 5000, 1e6), row('b', 5000, 0, 1e6)],
      ),
    ).toEqual([['a'], ['b']]);
  });

  it('a day before with few steps says nothing about failures either', () => {
    expect(names([row('a', 10_000, 6000, 100)], [row('a', 3, 2, 100)])).toEqual([['a'], []]);
  });

  it('without a day before only failures count, and nothing is called usual', () => {
    const { look, rest } = listOf([row('a', 500, 200, 100), row('b', 500, 0, 9e9)], null);
    expect(look.map((r) => [r.value?.value, r.why, r.times])).toEqual([['a', 'failed', null]]);
    expect(rest[0]?.times).toBeNull();
  });

  it('a value of another type is another row, and none is one, too', () => {
    const own = { ...row('1', 200, 0, 100), values: [{ type: 'int', value: '1' }] } as Row;
    const none = { ...row('', 300, 0, 100), values: [null] } as Row;
    const { rest } = listOf([own, none], [row('1', 200, 0, 10)]);
    expect(rest.map((r) => [r.value, r.times])).toEqual([
      [null, null],
      [{ type: 'int', value: '1' }, null],
    ]);
  });
});

describe('unit:traces-asks', () => {
  const r = (q: string) => readQuery(asked(q));
  const pressed = (on: Reading, ...of: [TraceAttribute, TraceValue | null, TraceSelected | null]) =>
    cleaned(apply(on, pressEdit(on, ...of)));

  it('begins with requests, and asks for the picture and the list of the steps', () => {
    expect(START).toBe('{ nestedSetParent < 0 }');
    expect(pictureText(r(''))).toBe('{ nestedSetParent < 0 } | histogram_over_time(duration)');
    expect([isOfRequests(r('')), isOfRequests(r('{ }'))]).toEqual([true, false]);
    expect(pictureText(r('{ name = "a" } | rate() by (name)'))).toBe(
      '{ name = "a" } | histogram_over_time(duration)',
    );
    expect(searchText(r('{ name = "a" } | rate()'), null)).toBe('{ name = "a" }');
    expect(searchText(r(''), { from: 0, to: 1, min: 2 ** 30, max: 2 ** 32 })).toBe(
      '{ nestedSetParent < 0 && duration > 1.073741824s && duration <= 4.294967296s }',
    );
  });

  it.each([
    ['{ name = "a" }', null],
    ['{ name = "a" } | rate()', null],
    ['{ name = "a" } && { status = error }', 'two-steps'],
    ['{ name = "a" } >> { status = error }', 'by-hand'],
    ['{ name = "a" } | count() > 2', 'by-hand'],
  ])('%s: %s', (q, why) => {
    expect(uncounted(r(q))).toBe(why);
  });

  it.each([
    ['', '{ }'],
    ['{ resource.hall = "a" && name = "x" && status = error }', '{ name = "x" }'],
    ['{ .hall = "a" }', '{ }'],
    // Of the first step alone: nothing is known of the others, but how long the request took.
    [
      '{ nestedSetParent < 0 && name = "x" && duration > 1s && resource.region = "eu" }',
      '{ trace:duration > 1s }',
    ],
    ['{ nestedSetParent < 0 && trace:duration > 1s }', '{ trace:duration > 1s }'],
    ['{ (name = "a" || kind = server) && status = error }', '{ (name = "a" || kind = server) }'],
  ])('the list of %s counts %s', (q, own) => {
    expect(listText(r(q), HALL)).toBe(own);
  });

  it('names the conditions that the list leaves out', () => {
    const q = '{ nestedSetParent < 0 && name = "x" && status = error && duration > 1s }';
    expect(leftOut(r(q), HALL)).toEqual([1, 2]);
    expect(leftOut(r('{ name = "x" && resource.hall = "a" }'), HALL)).toEqual([1]);
  });

  it('what is found by hand is requests, as the whole of them is measured', () => {
    expect(isOfRequests(r('{ status = error } | count() > 2'))).toBe(true);
    expect(isOfRequests(r('{ status = error } | rate()'))).toBe(false);
  });

  it('of where steps ran the list counts those that answer somebody', () => {
    expect(answersText('{ }', HALL)).toBe('{ (kind = server || kind = consumer) }');
    expect(answersText('{ name = "x" }', HALL)).toBe(
      '{ name = "x" && (kind = server || kind = consumer) }',
    );
    expect(answersText('{ kind = client }', HALL)).toBeNull();
    expect(answersText('{ }', { scope: 'span', key: 'hall' })).toBeNull();
    expect(answersText('{ }', { intrinsic: 'name' })).toBeNull();
  });

  it('a press takes a value, another one takes its place, and once more takes it out', () => {
    const a = pressed(r(''), HALL, text('a'), null);
    expect(a).toBe('{ resource.hall = "a" }');
    expect(chosenOf(r(a), HALL)).toEqual(text('a'));
    const b = pressed(r(a), HALL, text('b'), null);
    expect(b).toBe('{ resource.hall = "b" }');
    expect(pressed(r(b), HALL, text('b'), null)).toBe(START);
    expect(pressed(r('{ name = "x" && resource.hall = "b" }'), HALL, text('b'), null)).toBe(
      '{ name = "x" }',
    );
    expect(pressed(r(''), HALL, null, null)).toBe('{ resource.hall = nil }');
  });

  it('with a selection the durations are of the whole request, in round numbers', () => {
    const sel = { from: 0, to: 1, min: 2 ** 30, max: 2 ** 32 };
    const once = pressed(r(''), HALL, text('a'), sel);
    expect(once).toBe(
      '{ resource.hall = "a" && trace:duration > 1.07s && trace:duration <= 4.3s }',
    );
    expect(roundly({ min: 0, max: 1024 })).toEqual({ min: 0, max: 1030 });
  });

  it('nothing left is the beginning', () => {
    expect(cleaned('{ }')).toBe(START);
    expect(cleaned('{ } | rate()')).toBe('{ } | rate()');
  });
});

describe('unit:traces-typed', () => {
  const tags = [
    { scope: 'resource', key: 'hall' },
    { scope: 'span', key: 'twice' },
    { scope: 'resource', key: 'twice' },
  ] as const;
  const said = (typed: string) => {
    const t = typedAs(typed, tags);
    return t?.to === 'conditions'
      ? t.conditions.map((c) => (c.kind === 'first' ? c : { ...c, field: undefined }))
      : t;
  };

  it('an id opens its trace, and a query is one', () => {
    expect(typedAs(' 7ACE0000000000000000000000000001 ', [])).toEqual({
      to: 'trace',
      id: '7ace0000000000000000000000000001',
    });
    expect(typedAs('{ name = "a" }', [])).toEqual({ to: 'query', text: '{ name = "a" }' });
    expect([typedAs('  ', []), typedAs('""', [])]).toEqual([null, null]);
  });

  it('a word is a part of the name, also one with an address in it', () => {
    expect(said('checkout "a b" http://x')).toMatchObject([
      { kind: 'contains', text: 'checkout' },
      { kind: 'contains', text: 'a b' },
      { kind: 'contains', text: 'http://x' },
    ]);
  });

  it('a field with a value, where it stands if that is known, a number as either', () => {
    expect(typedAs('hall:a', tags)).toMatchObject({
      conditions: [{ kind: 'is', field: { scope: 'resource', key: 'hall' }, values: [text('a')] }],
    });
    expect(typedAs('twice:3 other:"3"', tags)).toMatchObject({
      conditions: [
        {
          field: { scope: 'any', key: 'twice' },
          values: [text('3'), { type: 'int', value: '3' }],
        },
        { field: { scope: 'any', key: 'other' }, values: [text('3')] },
      ],
    });
    expect(typedAs('status:error duration:>2s', tags)).toMatchObject({
      conditions: [
        { kind: 'is', field: { intrinsic: 'status' } },
        { kind: 'range', min: { value: { value: '2s' }, closed: false } },
      ],
    });
  });
});

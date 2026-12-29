/**
 * unit:import-fields, value mappings (#423; T28-005, T28-009): each kind of mapping of a source's file as ours, no value
 * healthier than there, and what is lost is said.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec, FieldMapping } from '../api/types';
import type { ValueMapping } from '../engine/api';
import { checkBoardSpec } from '../boards/spec';
import { lookOf } from '../vis/mappedLooks';
import { mappingOf } from '../vis/mappings';
import { matchMapping } from '../vis/valueMappings';
import { textLooks } from '../vis/table/textMappings';
import { stateOf } from '../vis/thresholds';
import { convertBoard } from './convert';
import { randomInts } from '../test/randomInts';
import { paintMappings, textMappings } from './mappings';
import { readSource } from './read';
import type { Note } from './report';
import { colourState, justAbove, justBelow } from './thresholds';

type Json = Record<string, unknown>;
interface Made {
  readonly vis: DataPanelSpec['vis'];
  readonly notes: readonly Note[];
  readonly codes: readonly string[];
  readonly verdict: string;
}

/** The one that is the easiest to read. */
const shortest = (xs: readonly string[]): string | undefined =>
  [...xs].sort((a, b) => a.length - b.length)[0];

async function madeAll(
  panels: readonly Json[],
  schemaVersion: number | null = 42,
): Promise<Made[]> {
  const board = {
    title: 'T',
    ...(schemaVersion === null ? {} : { schemaVersion }),
    panels: panels.map((p, i) => ({
      id: i + 1,
      title: 'P',
      gridPos: { x: 0, y: i * 8, w: 12, h: 8 },
      datasource: { type: 'prometheus' },
      targets: [{ refId: 'A', expr: 'sum by (a) (x)', legendFormat: '{{a}}' }],
      ...p,
    })),
  };
  const read = await readSource(JSON.stringify(board));
  if (!read.ok) throw new Error('not read');
  const [out] = convertBoard(read.board, new Map());
  if (out === undefined) throw new Error('no board');
  expect(checkBoardSpec(out.spec)).toEqual([]);
  return out.report.panels.map((r, i) => ({
    vis: (out.spec.panels[i] as DataPanelSpec).vis,
    notes: r.notes,
    codes: r.notes.map((n) => n.code),
    verdict: r.verdict,
  }));
}
/** The state of `v` on a state timeline. */
function timelineState(m: Made, v: number) {
  const xs = (m.vis.options?.mappings ?? []) as readonly ValueMapping[];
  const colour = xs[matchMapping(xs, v) ?? -1]?.colour;
  return colour?.role === 'state' ? colour.state : undefined;
}

async function made(panel: Json, schemaVersion?: number | null): Promise<Made> {
  const [one] = await madeAll([panel], schemaVersion);
  if (one === undefined) throw new Error('no panel');
  return one;
}

const value = (options: Json): Json => ({ type: 'value', options });
const range = (from: unknown, to: unknown, result: Json): Json => ({
  type: 'range',
  options: { from, to, result },
});
const regex = (pattern: string, result: Json): Json => ({
  type: 'regex',
  options: { pattern, result },
});
const special = (match: string, result: Json): Json => ({
  type: 'special',
  options: { match, result },
});
const steps = (...xs: readonly (readonly [number | null, string])[]): Json => ({
  thresholds: { mode: 'absolute', steps: xs.map(([value1, color]) => ({ value: value1, color })) },
});
const GREEN = steps([null, 'green']);
const HOT = steps([null, 'green'], [5, 'red']);
const fixed = (fixedColor: string): Json => ({ color: { mode: 'fixed', fixedColor } });
const over = (name: string, ...properties: Json[]): Json => ({
  matcher: { id: 'byName', options: name },
  properties,
});
const maps = (...xs: Json[]): Json => ({ id: 'mappings', value: xs });
const stat = (mappings: readonly Json[], defaults: Json = GREEN, more: Json = {}): Json => ({
  type: 'stat',
  options: { colorMode: 'value' },
  fieldConfig: { defaults: { ...defaults, mappings }, overrides: [] },
  ...more,
});
const at = (v: number): FieldMapping['match'] => ({ kind: 'value', value: v });
const state = (s: string) => ({ role: 'state', state: s });
const args = (m: Made, code: string) => m.notes.find((n) => n.code === code)?.args;
/** The state and the colour of `v` on `m`, by the panel's own mappings and thresholds. */
const look = (m: Made, v: number) => {
  const by = stateOf(m.vis.thresholds ?? null, v);
  return lookOf(mappingOf(v, m.vis.fields?.defaults?.mappings), by) ?? { state: by };
};

describe('mappings of a file', () => {
  it('numbers, with their texts and states; null is the no-value text', async () => {
    const m = await made(
      stat([
        value({
          0: { text: 'DOWN', color: 'red', index: 0 },
          1: { text: 'UP', color: 'dark-green', index: 1 },
          '-1.5': { color: 'yellow' },
          null: { text: 'none' },
          other: { text: 'never', color: 'red' },
          '007': { text: 'never' },
        }),
        range(2, 3, { text: 'some', color: 'orange' }),
        range(null, -9, { text: 'low' }),
        range(4, 4, { text: 'four' }),
        range(9, 8, { text: 'never' }),
      ]),
    );
    expect(m.vis.fields?.defaults).toEqual({
      noValue: 'none',
      mappings: [
        { match: at(0), text: 'DOWN', colour: state('failing') },
        { match: at(1), text: 'UP', colour: state('ok') },
        { match: at(-1.5), colour: state('watch') },
        { match: { kind: 'range', gte: 2, lte: 3 }, text: 'some', colour: state('degraded') },
        { match: { kind: 'range', lte: -9 }, text: 'low' },
        { match: at(4), text: 'four' },
      ],
    });
    expect([m.verdict, m.codes]).toEqual(['exact', []]);
  });

  it('texts, patterns and booleans take no number there either', async () => {
    const m = await made(
      stat([
        regex('.*', { text: 'x', color: 'red' }),
        special('empty', { text: 'x' }),
        special('true', { text: 'yes', color: 'green' }),
        special('false', { text: 'no', color: 'red' }),
        value({ up: { text: 'UP' } }),
      ]),
    );
    expect(m.vis.fields).toBeUndefined();
    expect(m.codes).toEqual([]);
  });

  it('what has no place is lost, and no later mapping gets its values', async () => {
    const green = { text: 'fine', color: 'green' };
    // Not a number.
    const nan = await made(stat([special('nan', { text: 'x', color: 'red' })]));
    expect(args(nan, 'mappings')).toEqual({ count: 1, what: 'nan “x” red' });
    // Every number is of a range without ends: a trouble stays one, and any other is said.
    const all = (color: string) =>
      made(stat([range(null, null, { text: 'x', color }), range(0, 9, green)], HOT));
    const [bad, blue] = [await all('red'), await all('blue')];
    expect([-9, 0, 9].map((v) => look(bad, v).state)).toEqual(['failing', 'failing', 'failing']);
    expect([-9, 0, 9].map((v) => look(blue, v).state)).toEqual([null, null, 'failing']);
    for (const x of [bad, blue])
      expect([x.verdict, args(x, 'mappings')?.['count']]).toEqual(['approximated', 1]);
    // One that shows nothing of its own keeps its value from the range after it.
    const hole = await made(stat([value({ 5: {} }), range(0, 9, green)], HOT));
    expect(hole.vis.fields?.defaults?.mappings?.map((x) => x.match)).toEqual([
      { kind: 'range', gte: 0, lt: 5 },
      { kind: 'range', gt: 5, lte: 9 },
    ]);
    expect([4, 5, 6].map((v) => look(hole, v).state)).toEqual(['ok', 'failing', 'ok']);
    // Over the limit: a trouble goes on for ever, a healthy one ends.
    const far = await made(
      stat([range(1, 1e18, { color: 'red' }), range(-1e18, 0, { color: 'green' })]),
    );
    expect(far.vis.fields?.defaults?.mappings?.map((x) => x.match)).toEqual([
      { kind: 'range', gte: 1 },
      { kind: 'range', gte: -1e15, lte: 0 },
    ]);
    expect(args(far, 'mappings')?.['count']).toBe(2);
    // The 33rd.
    const many = await made(
      stat([value(Object.fromEntries(Array.from({ length: 33 }, (_, i) => [i, { text: 'x' }])))]),
    );
    expect(many.vis.fields?.defaults?.mappings).toHaveLength(32);
    expect(args(many, 'mappings')).toEqual({ count: 1, what: '32 “x”' });
  });

  it('old texts have no colour, but where the file’s numbers in them had one', async () => {
    const old = (text: string, value1: unknown = '0'): Json => ({
      id: 1,
      op: '=',
      type: 1,
      from: '',
      to: '',
      text,
      value: value1,
    });
    const m = await made(
      stat(
        [
          old('DOWN'),
          { type: 2, from: '1', to: '3', text: 'UP', value: '' },
          { type: 2, from: 'null', to: 'null', text: 'none', value: '' },
          old('', ''),
        ],
        HOT,
      ),
    );
    expect(m.vis.fields?.defaults).toEqual({
      noValue: 'none',
      mappings: [
        { match: at(0), text: 'DOWN' },
        { match: { kind: 'range', gte: 1, lte: 3 }, text: 'UP' },
      ],
    });
    expect(m.codes).toEqual([]);
    // Read anew, 0 has the colour of 100 there.
    const number = await made(stat([old('100 %')], HOT));
    expect([look(number, 0).state, number.codes]).toEqual(['failing', ['mappedState']]);
    // Compared as a number in some releases, and in the newest as a text, which it isn't.
    const near = await made(stat([old('one', '1.0')]));
    expect(near.vis.fields).toBeUndefined();
    expect(near.codes).toEqual(['mappedReleases']);
  });

  it('texts: one line, cut at 64; icons and blank texts are said', async () => {
    const m = await made(
      stat([
        value({
          0: { text: 'a\nb', icon: 'check' },
          1: { text: 'x'.repeat(65) },
          2: { text: ' ', color: 'red' },
        }),
      ]),
    );
    expect(m.vis.fields?.defaults?.mappings?.map((x) => x.text)).toEqual([
      'a b',
      'x'.repeat(64),
      undefined,
    ]);
    expect([m.verdict, args(m, 'mappedLook')?.['what']]).toEqual([
      'exact',
      'icon, long text, empty text',
    ]);
  });

  it('a hue without a state is one that nobody reads as trouble or healthy, and each its own', async () => {
    const cs = ['blue', 'light-blue', 'purple', 'rgb(255, 0, 150)'];
    const m = await made(
      stat([value(Object.fromEntries(cs.map((color, i) => [i, { text: 'x', color }])))]),
    );
    const got = m.vis.fields?.defaults?.mappings?.map((x) => x.colour?.index);
    expect(new Set(got).size).toBe(4);
    for (const i of got ?? []) expect([0, 3, 4, 6]).toContain(i);
    expect(m.verdict).toBe('exact');
    const five = await made(
      stat([
        value(Object.fromEntries([...cs, 'rgb(0, 200, 230)'].map((color, i) => [i, { color }]))),
      ]),
    );
    expect(five.codes).toEqual(['coloursShared']);
    // One colour of the file, of a series and of a value, is one here.
    const same = await made(
      stat([value({ 0: { color: 'purple' }, 1: { color: 'blue' } })], fixed('purple')),
    );
    expect(same.vis.fields?.defaults?.colour?.token).toBe('series-4');
    expect(same.vis.fields?.defaults?.mappings?.map((x) => x.colour?.index)).toEqual([3, 0]);
  });

  it('a state by the thresholds that the source’s colour hides is said', async () => {
    const one = (v: number, color: string, defaults = HOT) =>
      made(stat([value({ [v]: { text: 'x', color } })], defaults));
    // Blue over a healthy step shows; over a failing one the state stays.
    expect((await one(1, 'blue')).codes).toEqual([]);
    const bad = await one(5, 'blue');
    expect([look(bad, 5).state, bad.verdict, args(bad, 'mappedState')]).toEqual([
      'failing',
      'approximated',
      { what: '5' },
    ]);
    // White has none here, so any state of the steps is one too many.
    expect((await one(1, 'white')).codes).toEqual(['mappedState']);
    const none = await one(1, 'white', GREEN);
    expect([none.verdict, none.codes, none.vis.fields?.defaults?.mappings]).toEqual([
      'exact',
      ['mappedLook'],
      [{ match: at(1), text: 'x' }],
    ]);
    // Without a text nothing is left of it.
    const bare = await made(stat([value({ 1: { color: 'white' } })], HOT));
    expect([bare.vis.fields, bare.codes]).toEqual([undefined, ['mappings']]);
    // An endless trouble over steps that call an infinite value healthy.
    const ends = await made(
      stat([range(9, null, { color: 'red' })], steps([null, 'red'], [5, 'green'])),
    );
    expect(ends.codes).toEqual(['mappedState']);
  });

  it('one colour of the panel stays where every coloured mapping has a place', async () => {
    const up = value({ 0: { color: 'red' }, 1: { color: 'green' } });
    for (const type of ['stat', 'bargauge', 'piechart', 'barchart']) {
      const m = await made({ ...stat([up], fixed('green')), type });
      const { defaults, overrides } = m.vis.fields ?? {};
      expect((defaults?.colour ?? overrides?.[0]?.set.colour)?.token, type).toBe('series-3');
      expect(
        [0, 1, 2].map((v) => look(m, v).state),
        type,
      ).toEqual(['failing', 'ok', null]);
      const lost = await made({
        ...stat([up, special('nan', { color: 'red' })], fixed('green')),
        type,
      });
      expect(lost.vis.fields?.defaults?.colour, type).toBeUndefined();
      expect(lost.vis.fields?.overrides, type).toBeUndefined();
      expect(lost.verdict, type).toBe('approximated');
    }
    // White figures: the colours of the mappings show, so they aren't all in the text's.
    const white = await made(stat([up], fixed('white')));
    expect(white.vis.options?.colourMode).toBe('value');
    expect(white.codes).toEqual(['lineOption']);
  });

  it('figures without a colour have none by a mapping', async () => {
    const m = await made(
      stat([value({ 0: { text: 'DOWN', color: 'red' }, 1: { color: 'green' } })], HOT, {
        options: { colorMode: 'none' },
      }),
    );
    expect(m.vis.fields?.defaults?.mappings).toEqual([{ match: at(0), text: 'DOWN' }]);
    expect(m.codes).toEqual([]);
  });

  it('a line shows the texts alone, a gauge no colour but a state’s', async () => {
    const both = [value({ 0: { text: 'DOWN', color: 'red' }, 1: { text: 'x', color: 'blue' } })];
    const line = await made({ ...stat(both, {}, { options: {} }), type: 'timeseries' });
    expect(line.vis.fields?.defaults?.mappings).toHaveLength(2);
    expect(line.codes).toEqual(['mappedState', 'mappedLook']);
    const gauge = await made({ ...stat(both, HOT), type: 'gauge' });
    expect(args(gauge, 'mappedState')).toEqual({ what: '1' });
  });

  it('a state timeline: a harmless colour never reads as trouble there', async () => {
    const cs = ['blue', 'purple', 'white', 'light-blue', 'text', 'blue', 'purple', 'dark-blue'];
    const m = await made({
      ...stat([value(Object.fromEntries(cs.map((color, i) => [i, { text: 'x', color }])))]),
      type: 'state-timeline',
      options: {},
    });
    const got = m.vis.options?.mappings?.map((x) => x.colour.index);
    expect(got).toHaveLength(8);
    for (const i of got ?? []) expect([0, 3, 4, 6]).toContain(i);
    expect([got?.[0], got?.[1]]).toEqual([got?.[5], got?.[6]]);
  });

  it('a state timeline: one without a colour has none of a coloured one, or it is said', async () => {
    const of = (list: Json) =>
      made({ ...stat([value(list)]), type: 'state-timeline', options: {} });
    const two = await of({ 0: { text: 'idle' }, 1: { text: 'busy', color: 'blue' } });
    const colours = two.vis.options?.mappings?.map((x) => x.colour.index) ?? [];
    expect(new Set(colours).size).toBe(2);
    expect(two.codes).not.toContain('coloursShared');
    const many = await of(Object.fromEntries([0, 1, 2, 3, 4].map((v) => [v, { text: 'x' }])));
    expect(many.codes).toContain('coloursShared');
  });

  it('a state timeline: a range has both its ends, and equal ones are a value', async () => {
    const of = (list: Json[], schema = 42) =>
      made({ ...stat(list), type: 'state-timeline', options: {} }, schema);
    const at1 = timelineState;
    const RED = { text: 'x', color: 'red' };
    const OK1 = { text: 'y', color: 'green' };
    const edge = await of([range(0, 5, RED), range(5, 10, OK1)]);
    expect([0, 5, justAbove(5), 10, justAbove(10)].map((v) => at1(edge, v))).toEqual([
      'failing',
      'failing',
      'ok',
      'ok',
      undefined,
    ]);
    expect(edge.notes.filter((n) => n.args?.['what'] !== 'thresholds')).toEqual([]);
    const zero = await of([range(0, 0, RED), range(-5, 0, RED), range(0, 100, OK1)]);
    expect([-5, 0, 1e-12, 1].map((v) => at1(zero, v))).toEqual(['failing', 'failing', 'ok', 'ok']);
    // Both readings of an open end, the worse one of each value.
    const open = await of([range(0, null, RED), range(0, 100, OK1)], 40);
    expect([at1(open, 0), at1(open, 9), open.codes.includes('mappedReleases')]).toEqual([
      'failing',
      'failing',
      true,
    ]);
    const fine = await of([range(1, null, OK1), range(1, 100, RED)], 40);
    expect(at1(fine, 9)).toBe('failing');
  });

  it('a kind without fields says what it leaves out', async () => {
    const m = await made({ ...stat([value({ 0: { text: 'x' } })]), type: 'histogram' });
    expect([m.vis.fields, args(m, 'mappings')]).toEqual([undefined, { count: 1 }]);
  });
});

describe('a value whose mapping is lost gets no other look', () => {
  const FULL = { text: 'FULL', color: 'red' };
  const OK = { text: 'OK', color: 'green' };

  it('beyond 1e15: later ranges end there, and thresholds call it Unknown', async () => {
    for (const [first, then, far, near] of [
      [range(2e15, null, FULL), range(0, null, OK), 3e15, 5],
      [range(null, -2e15, FULL), range(null, 0, OK), -3e15, -5],
      [value({ [String(2e15)]: FULL }), range(0, null, OK), 2e15, 5],
    ] as const) {
      const m = await made(stat([first, then], steps([null, 'green'])));
      expect(look(m, far).state).not.toBe('ok');
      expect(look(m, near).state).toBe('ok');
      expect(args(m, 'mappings')?.['count']).toBeGreaterThan(0);
      const falling = await made(stat([first], steps([null, 'red'], [-9e14, 'green'])));
      expect(look(falling, far).state).not.toBe('ok');
      expect(look(falling, near).state).toBe('ok');
    }
  });

  it('over 32: what is cut is Unknown where the thresholds are fine', async () => {
    const list = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [i, { text: 'x', color: i === 35 ? 'red' : 'green' }]),
    );
    const m = await made(stat([value(list)], steps([null, 'green'], [90, 'red'])));
    expect([30, 35, 36, 95].map((v) => look(m, v).state)).toEqual([
      'ok',
      'unknown',
      'ok',
      'failing',
    ]);
    expect(m.vis.fields?.defaults?.mappings).toHaveLength(32);
    expect(m.verdict).toBe('approximated');
  });

  it('a range cut to more pieces than a list holds: the rest is Unknown, and named', async () => {
    const holes = Array.from({ length: 40 }, (_, i) => value({ [i]: {} }));
    const m = await made(
      stat([...holes, range(0, 100, FULL)], steps([null, 'green'], [900, 'red'])),
    );
    expect([0.5, 38.5, 50].map((v) => look(m, v).state)).toEqual(['failing', 'unknown', 'unknown']);
    expect(m.codes).toContain('mappings');
  });

  it('thousands of values: none of the last is healthy', async () => {
    const all = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [2 * i, FULL]));
    const m = await made(stat([value(all)], steps([null, 'green'], [9000, 'red'])));
    for (const v of [0, 100, 4060, 5000, 5998]) expect(look(m, v).state, String(v)).not.toBe('ok');
  });

  it('that nobody can read: no later one counts', async () => {
    for (const odd of [range('a lot', 9, FULL), { type: 'other', options: { result: FULL } }]) {
      const m = await made(stat([odd, range(0, 9, OK)], HOT));
      expect([0, 5].map((v) => look(m, v).state)).toEqual(['unknown', 'failing']);
    }
  });

  it('an override that nobody can place takes the panel’s colour as well', async () => {
    const m = await made({
      type: 'bargauge',
      fieldConfig: {
        defaults: { ...fixed('green'), mappings: [value({ 0: { text: 'DOWN', color: 'red' } })] },
        overrides: [
          {
            matcher: { id: 'byValue', options: { op: 'gt' } },
            properties: [maps(value({ 1: { text: 'UP' } }))],
          },
        ],
      },
    });
    expect(m.vis.fields).toBeUndefined();
    expect(m.verdict).toBe('approximated');
    // Of one override's list, only its series lose theirs.
    const two = await made({
      type: 'bargauge',
      fieldConfig: {
        defaults: {},
        overrides: [
          over('a', maps(value({ 0: { color: 'red' } })), {
            id: 'color',
            value: fixed('green').color,
          }),
          over('b', { id: 'color', value: fixed('green').color }),
          { matcher: { id: 'byValue' }, properties: [maps()] },
        ],
      },
    });
    expect(two.vis.fields?.overrides?.map((o) => o.match.name)).toEqual(['b']);
  });

  it('over 32 overrides: no list, and no green in place of its red', async () => {
    const m = await made({
      type: 'bargauge',
      fieldConfig: {
        defaults: { ...fixed('green'), mappings: [value({ 0: { color: 'red' } })] },
        overrides: Array.from({ length: 33 }, (_, i) =>
          over(`s${String(i)}`, maps(value({ 1: { text: 'x' } })), { id: 'decimals', value: 1 }),
        ),
      },
    });
    expect(JSON.stringify(m.vis.fields)).not.toMatch(/mappings|colour/);
    expect(m.vis.fields?.overrides).toHaveLength(32);
  });

  it('bars that are rows of a table: a lost red takes the one colour', async () => {
    const m = await made({
      type: 'barchart',
      targets: [
        { refId: 'A', expr: 'sum by (a) (x)', format: 'table', instant: true, range: false },
      ],
      fieldConfig: {
        defaults: { ...fixed('green'), mappings: [range(2e15, 3e15, { color: 'red' })] },
        overrides: [over('Value', maps(value({ 1: { text: 'x' } })))],
      },
    });
    expect(JSON.stringify(m.vis.fields ?? {})).not.toContain('colour');
  });

  it('a hostile list ends soon, with a note', async () => {
    const n = 2000;
    const holes = Array.from({ length: n }, (_, i) => value({ [i]: {} }));
    const ranges = Array.from({ length: n }, (_, i) =>
      range(-1, n + i, { text: 'x', color: 'red' }),
    );
    const keys = Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => [i, { text: 'x' }]));
    const patterns = Array.from({ length: n }, (_, i) => regex(`a${String(i)}.*`, { text: 'x' }));
    for (const list of [[...holes, ...ranges], [value(keys)], [...patterns, ...holes, ...patterns]])
      for (const type of ['stat', 'table']) {
        const from = performance.now();
        const m = await made({
          ...stat(list, HOT),
          type,
          ...(type === 'table' ? { options: {} } : {}),
        });
        expect(performance.now() - from).toBeLessThan(1000);
        if (type === 'table' || list.length !== patterns.length * 3)
          expect(m.codes).toContain('mappings');
      }
  }, 60_000);
});

describe('where releases of the source differ', () => {
  const OPEN = range(1, null, { text: 'UP', color: 'green' });
  it('an open end: by the schema of the file, else what looks worse, with a note', async () => {
    const of = (schema: number, list = [OPEN], more = HOT) => made(stat(list, more), schema);
    expect(look(await of(42), 7).state).toBe('ok');
    // The schema is of the release that saved the file: any may show an older one.
    for (const schema of [36, 39, 40, 41, null]) {
      const both = await made(stat([OPEN], HOT), schema);
      expect([look(both, 7).state, both.verdict, both.codes], String(schema)).toEqual([
        'failing',
        'approximated',
        ['mappedReleases'],
      ]);
      // Red from 5 on, over green.
      const red = await made(stat([range(5, null, { color: 'red' })]), schema);
      expect([look(red, 9).state, red.verdict], String(schema)).toEqual([
        'failing',
        'approximated',
      ]);
    }
    // Of a trouble the wide reading; and a warning gives way to a step that is worse.
    const bad = await of(41, [range(1, null, { color: 'orange' })]);
    expect([look(bad, 2).state, look(bad, 7).state]).toEqual(['degraded', 'failing']);
  });

  it('one that is split at the steps: a list still holds it', async () => {
    const values = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [i, { text: 'x' }]));
    const many = (top: readonly (readonly [number | null, string])[], color: string) =>
      made(stat([value(values), range(100, null, { color })], steps([null, 'green'], ...top)), 41);
    // Red is the worst in each part, so they are one again.
    const red = await many(
      [
        [200, 'orange'],
        [300, 'red'],
        [400, 'orange'],
      ],
      'red',
    );
    expect([red.vis.kind, red.codes.includes('refused')]).toEqual(['stat', false]);
    expect(red.vis.fields?.defaults?.mappings).toHaveLength(31);
    const parts = await many(
      [
        [200, 'yellow'],
        [300, 'orange'],
        [400, 'red'],
        [500, 'dark-red'],
      ],
      'yellow',
    );
    expect(parts.vis.kind).toBe('stat');
    expect(parts.vis.fields?.defaults?.mappings?.length).toBeLessThanOrEqual(32);
    for (const v of [150, 250, 350, 450, 550]) expect(look(parts, v).state).not.toBe('ok');
    expect(parts.codes).toContain('mappings');
  });

  it('old lists: values before ranges, and an empty end is 0', async () => {
    const list = [
      { type: 2, from: '0', to: '10', text: 'low', id: 1 },
      { type: 1, value: '5', text: 'BAD', id: 2 },
    ];
    const m = await made(stat(list), 27);
    expect(mappingOf(5, m.vis.fields?.defaults?.mappings)?.text).toBe('BAD');
    expect(mappingOf(4, m.vis.fields?.defaults?.mappings)?.text).toBe('low');
    expect(m.codes).toEqual(['mappedReleases']);
    const open = await made(stat([{ type: 2, from: '', to: '5', text: 'low' }]), 27);
    expect(mappingOf(-3, open.vis.fields?.defaults?.mappings)).toBeNull();
    expect(mappingOf(3, open.vis.fields?.defaults?.mappings)?.text).toBe('low');
    expect(open.codes).toEqual(['mappedReleases']);
    // In the order that the newest gives them there is nothing to say.
    expect((await made(stat([...list].reverse()), 27)).codes).toEqual([]);
  });
});

it('an infinite value that a colour is for: said', async () => {
  const m = await made(stat([range(5, null, { color: 'red' })]));
  expect([m.verdict, args(m, 'mappedInfinite')]).toEqual(['exact', { what: '5–' }]);
  expect((await made(stat([range(5, 9, { color: 'red' })]))).codes).toEqual([]);
  // Thresholds that call it healthy, under blue.
  expect(
    (await made(stat([range(5, null, { color: 'blue' })], steps([null, 'red'], [1, 'green']))))
      .codes,
  ).toEqual(['mappedState']);
});

it('the text for no data is of the list that has it', async () => {
  const NULL = special('null', { text: 'no data' });
  const own1 = maps(value({ 0: { text: 'IDLE' } }));
  const of = (defaults: Json, ...properties: Json[]) =>
    made({
      type: 'stat',
      fieldConfig: { defaults: { ...GREEN, ...defaults }, overrides: [over('a', ...properties)] },
    });
  const said = await of({ mappings: [NULL] }, own1);
  expect([said.verdict, args(said, 'mappedNull')]).toEqual(['approximated', { text: 'no data' }]);
  // The panel's own text is in force again, or the series has one.
  const again = await of({ mappings: [NULL], noValue: '-' }, own1);
  expect([again.verdict, again.vis.fields?.defaults?.noValue]).toEqual(['exact', 'no data']);
  expect(again.vis.fields?.overrides?.[0]?.set.noValue).toBe('-');
  const mine = await of({ mappings: [NULL] }, { id: 'noValue', value: 'none' }, own1);
  expect([mine.verdict, mine.vis.fields?.overrides?.[0]?.set.noValue]).toEqual(['exact', 'none']);
  expect((await of({ mappings: [NULL] }, { id: 'decimals', value: 1 })).verdict).toBe('exact');
  // The panel's mapping goes before a series' own text.
  const over1 = await of({ mappings: [NULL] }, { id: 'noValue', value: 'none' });
  expect([over1.verdict, over1.vis.fields]).toEqual([
    'exact',
    { defaults: { noValue: 'no data' } },
  ]);
  // An earlier override's text stays in force under a later list.
  const two = await made({
    type: 'stat',
    fieldConfig: {
      defaults: { ...GREEN, mappings: [NULL], noValue: '-' },
      overrides: [over('a', { id: 'noValue', value: 'n/a' }), over('a', own1)],
    },
  });
  expect(two.vis.fields?.overrides?.map((o) => o.set.noValue)).toEqual(['n/a', undefined]);
  expect(two.codes).toEqual(['mappedNull']);
});

describe('mappings of overrides', () => {
  const UP = value({ 1: { text: 'UP', color: 'green' } });
  const with1 = (...overrides: Json[]) =>
    made({
      type: 'stat',
      options: { colorMode: 'value' },
      fieldConfig: { defaults: { ...GREEN, mappings: [UP] }, overrides },
    });

  it('its list is in place of the panel’s, an empty one too', async () => {
    const m = await with1(
      over('a', maps(value({ 1: { text: 'ON', color: 'red' } }))),
      over('b', maps(special('null', { text: '-' }))),
      over('c', maps()),
    );
    expect(m.vis.fields?.overrides?.map((o) => o.set)).toEqual([
      { mappings: [{ match: at(1), text: 'ON', colour: state('failing') }] },
      { mappings: [], noValue: '-' },
      { mappings: [] },
    ]);
    expect(m.verdict).toBe('exact');
    // Without others an empty one says nothing.
    const none = await made({
      type: 'stat',
      fieldConfig: { defaults: GREEN, overrides: [over('a', maps())] },
    });
    expect(none.vis.fields).toBeUndefined();
  });

  it('of nobody knows which series: no other list may say that a value is healthy', async () => {
    const unknown = {
      matcher: { id: 'byValue', options: { op: 'gt' } },
      properties: [maps(value({ 1: { text: 'BAD', color: 'red' } }))],
    };
    const m = await with1(over('a', maps(UP)), unknown, over('b', maps(UP)));
    expect(m.vis.fields?.defaults).toBeUndefined();
    // A later one is in its place in the source too.
    expect(m.vis.fields?.overrides?.map((o) => o.match.name)).toEqual(['b']);
    expect(m.codes).toContain('overrideMatcher');
    expect(args(m, 'overrideValues')).toEqual({ count: 1, what: 'mappings' });
  });

  it('over 32 overrides: none is left without the list of its own', async () => {
    const m = await with1(
      ...Array.from({ length: 33 }, (_, i) =>
        over(`s${String(i)}`, maps(value({ 1: { color: 'red' } })), { id: 'decimals', value: 1 }),
      ),
    );
    expect(JSON.stringify(m.vis.fields)).not.toContain('mappings');
    expect(m.vis.fields?.overrides).toHaveLength(32);
    expect(m.codes).toContain('mappings');
  });

  it('bars that are rows of a table: a column’s own list takes the panel’s away', async () => {
    const rows = (...overrides: Json[]) =>
      made({
        type: 'barchart',
        targets: [
          { refId: 'A', expr: 'sum by (a) (x)', format: 'table', instant: true, range: false },
        ],
        fieldConfig: { defaults: { mappings: [UP] }, overrides },
      });
    const kept = await rows();
    expect(kept.vis.fields?.defaults?.mappings).toHaveLength(1);
    expect(args(kept, 'mappedLabels')).toEqual({ what: '1' });
    const lost = await rows(over('Value', maps(value({ 1: { color: 'red' } }))));
    expect(lost.vis.fields).toBeUndefined();
    expect(lost.codes).toContain('mappings');
  });
});

describe('steps as ranges', () => {
  const only = (...xs: (readonly [number | null, string])[]) => made(stat([], steps(...xs)));
  const seen = (m: Made, ...vs: number[]) => vs.map((v) => look(m, v).state);

  it('a hue without a state, an edge at 0, and neither rising nor falling', async () => {
    const blue = await only([null, 'red'], [0, 'blue'], [5, 'green']);
    expect(blue.vis.thresholds).toBeUndefined();
    expect(blue.vis.fields?.defaults?.mappings).toEqual([
      { match: { kind: 'range', lt: 0 }, colour: state('failing') },
      { match: { kind: 'range', gte: 0, lt: 5 }, colour: { role: 'series', index: 0 } },
      { match: { kind: 'range', gte: 5 }, colour: state('ok') },
    ]);
    expect([blue.verdict, blue.codes]).toEqual(['exact', ['thresholdsMapped']]);
    const zero = await only([null, 'red'], [0, 'green']);
    expect(seen(zero, -1e-12, 0)).toEqual(['failing', 'ok']);
    const hill = await only([null, 'green'], [1, 'red'], [2, 'green']);
    expect(seen(hill, justBelow(1), 1, justBelow(2), 2)).toEqual([
      'ok',
      'failing',
      'failing',
      'ok',
    ]);
    expect(hill.verdict).toBe('exact');
    // Those of the oldest form.
    const old = await made({
      type: 'singlestat',
      valueName: 'current',
      thresholds: '0,10',
      colors: ['red', 'blue', 'green'],
      colorValue: true,
      valueMaps: [{ value: '0', text: 'ZERO', op: '=' }],
    });
    expect(old.vis.fields?.defaults?.mappings?.[0]).toEqual({
      match: at(0),
      text: 'ZERO',
      colour: { role: 'series', index: 0 },
    });
    expect(old.codes).toEqual(['thresholdsMapped']);
  });

  it('what ours can say stays thresholds, and a kind with a scale keeps its own', async () => {
    const plain = await only([null, 'green'], [5, 'red']);
    expect([plain.vis.thresholds?.steps.length, plain.vis.fields]).toEqual([1, undefined]);
    // A step to white is healthy here, as before.
    const white = await only([null, 'green'], [5, 'white']);
    expect([white.vis.fields, white.codes]).toEqual([undefined, ['fixedColour']]);
    const gauge = await made({
      ...stat([], steps([null, 'red'], [0, 'green'])),
      type: 'gauge',
    });
    expect([gauge.vis.fields, gauge.codes.includes('thresholdZero')]).toEqual([undefined, true]);
    // A step that another at its value covers is nowhere.
    const covered = await only([null, 'green'], [1, 'blue'], [1, 'red']);
    expect([covered.vis.thresholds?.steps.length, covered.codes]).toEqual([1, []]);
  });

  it('a mapping without a colour has that of its step; over two steps nothing is changed', async () => {
    const red = steps([null, 'red'], [0, 'blue'], [5, 'green']);
    const zero = await made(stat([value({ '-1': { text: 'LOW' } })], red));
    expect(zero.vis.fields?.defaults?.mappings?.[0]).toEqual({
      match: at(-1),
      text: 'LOW',
      colour: state('failing'),
    });
    const inside = await made(stat([range(5, 9, { text: 'x' })], red));
    expect(inside.vis.fields?.defaults?.mappings?.[0]?.colour).toEqual(state('ok'));
    const wide = await made(stat([range(4, 5, { text: 'x' })], red));
    expect(wide.vis.thresholds).toBeDefined();
    expect(wide.vis.fields?.defaults?.mappings).toEqual([
      { match: { kind: 'range', gte: 4, lte: 5 }, text: 'x' },
    ]);
    expect(wide.codes).toContain('thresholdColours');
    // White stays without a state.
    const pale = await made(stat([value({ 0: { text: 'x', color: 'white' } })], red));
    expect([look(pale, 0).state, pale.verdict]).toEqual([null, 'exact']);
  });

  it('every list has them, and a series with a colour or steps of its own stops it', async () => {
    const panel = (...properties: Json[]) =>
      made({
        type: 'stat',
        options: { colorMode: 'value' },
        fieldConfig: {
          defaults: steps([null, 'red'], [0, 'green']),
          overrides: [over('a', ...properties)],
        },
      });
    const own = await panel(maps(value({ 1: { text: 'UP' } })));
    expect(own.vis.fields?.overrides?.[0]?.set.mappings).toEqual([
      { match: at(1), text: 'UP', colour: state('ok') },
      ...(own.vis.fields?.defaults?.mappings ?? []),
    ]);
    for (const p of [
      { id: 'color', value: { mode: 'fixed', fixedColor: 'purple' } },
      { id: 'thresholds', value: steps([null, 'red'])['thresholds'] },
    ])
      expect((await panel(p)).vis.thresholds, p.id).toBeDefined();
  });

  /** How a release reads an open end of a range. */
  const SCHEMAS = [42, 36, 37, 38, 39, 40, 41, null, 43] as const;
  const readings = (schema: number | null): readonly number[] =>
    schema !== null && schema >= 42 ? [Infinity] : [Infinity, 0];
  const COLOURS = ['green', 'yellow', 'orange', 'red', 'blue', 'purple', 'white'];
  const NUMBERS = [...Array.from({ length: 21 }, (_, i) => i - 10), -3e15, 2e15, 5e15];
  /** Mappings at random: few or more than a list holds, some that nobody can read. */
  const listOf = (rnd: (n: number) => number, few: number): Json[] =>
    Array.from({ length: rnd(40) === 0 ? 30 + rnd(8) : rnd(few) }, (): Json => {
      const result = {
        ...(rnd(3) === 0 ? {} : { text: 'x' }),
        ...(rnd(3) === 0 ? {} : { color: COLOURS[rnd(COLOURS.length)] }),
      };
      const one = (): number => NUMBERS[rnd(NUMBERS.length)] ?? 0;
      const [a, b] = [one(), one()];
      const end = (v: number): number | null => (rnd(5) === 0 ? null : v);
      if (rnd(30) === 0) return range('odd', b, result);
      return rnd(2) === 0
        ? value({ [String(a)]: result })
        : range(end(Math.min(a, b)), end(Math.max(a, b)), result);
    });
  const trouble = (x: string | null): boolean => x !== null && x !== 'ok';
  const stateIn = (colour: string): string | null => {
    const { state: s, sure } = colourState(colour);
    return sure ? s : null;
  };

  it('10,000 random panels: each value has the source’s state, or a note says otherwise', async () => {
    const rnd = randomInts(11);
    const pick = (): string => COLOURS[rnd(COLOURS.length)] ?? '';
    const cases = Array.from({ length: 10_000 }, () => {
      const edges = Array.from({ length: rnd(5) }, () => rnd(21) - 10).sort((a, b) => a - b);
      const levels = [null, ...edges].map((v) => [v, pick()] as const);
      // Nearly as many as a list holds, and one that each step may split.
      const full = [
        value(
          Object.fromEntries(
            Array.from({ length: 29 + rnd(3) }, (_, i) => [100 + i, { text: 'x' }]),
          ),
        ),
        range(rnd(10) - 12, null, { color: ['yellow', 'orange'][rnd(2)] }),
      ];
      const mappings = rnd(20) === 0 ? full : listOf(rnd, 4);
      return { edges, levels, mappings, mode: rnd(8) === 0 ? fixed(pick()) : {} };
    });
    expect(new Set(cases.map((c) => JSON.stringify(c))).size).toBeGreaterThan(9000);
    let exact = 0;
    const bad: string[] = [];
    let ranged = 0;
    for (let i = 0; i < cases.length; i += 200) {
      const some = cases.slice(i, i + 200);
      const schema = SCHEMAS[(i / 200) % SCHEMAS.length] ?? null;
      const got = await madeAll(
        some.map((c) => stat(c.mappings, { ...steps(...c.levels), ...c.mode })),
        schema,
      );
      some.forEach((c, k) => {
        const m = got[k];
        if (m === undefined) throw new Error('no panel');
        // However full its lists are, it stays a panel.
        if (m.vis.kind !== 'stat') bad.push(`${JSON.stringify(c)}: a text`);
        if (m.verdict === 'exact') exact += 1;
        if (m.codes.includes('thresholdsMapped')) ranged += 1;
        const points = [...c.edges, ...c.mappings.flatMap(pointsOf), -99, 99, 1e15];
        for (const v of points.flatMap((e) => [e, justBelow(e), justAbove(e), e + 0.5])) {
          const wants = readings(schema).map((open) =>
            stateIn(sourceColour(c.mappings, c.levels, c.mode, v, open)),
          );
          const mine = look(m, v);
          const what = `${String(schema)} ${JSON.stringify(c)} at ${String(v)}: ${String(mine.state)}, not ${wants.join('/')}`;
          // A note doesn't make it right that a value looks healthy; those of thresholds alone are of another rule.
          const unread = wants.some(trouble) && mine.state === 'ok';
          if (
            unread &&
            !m.codes.some((x) => /^threshold(s?(Mixed|Dropped|Constant)|Zero|Colours)/.test(x))
          )
            bad.push(what);
          if (m.verdict !== 'exact') continue;
          // A panel that is green all over has no state here.
          const plain =
            mine.state === null &&
            m.vis.thresholds === undefined &&
            !m.codes.includes('thresholdsMapped');
          for (const want of wants)
            if (mine.state !== want && !(plain && want === 'ok')) bad.push(what);
        }
      });
    }
    expect(shortest(bad)).toBeUndefined();
    // It says something only if many come out exact, by either way.
    expect(exact).toBeGreaterThan(3000);
    expect(ranged).toBeGreaterThan(1000);
  }, 120_000);

  it('3,000 random state timelines: no value looks healthier than there, and an exact one is the same', async () => {
    const rnd = randomInts(31);
    const cases = Array.from({ length: 3000 }, () => listOf(rnd, 5));
    // Short lists of few numbers: some come twice.
    expect(new Set(cases.map((c) => JSON.stringify(c))).size).toBeGreaterThan(2200);
    const bad: string[] = [];
    let exact = 0;
    for (let i = 0; i < cases.length; i += 200) {
      const some = cases.slice(i, i + 200);
      const schema = SCHEMAS[(i / 200) % SCHEMAS.length] ?? null;
      const got = await madeAll(
        some.map((c) => ({ ...stat(c, {}), type: 'state-timeline', options: {} })),
        schema,
      );
      some.forEach((c, k) => {
        const m = got[k];
        if (m === undefined) throw new Error('no panel');
        // With no list at all its colours by thresholds are said.
        const same = !m.notes.some((n) => /^mapp/.test(n.code));
        if (same) exact += 1;
        for (const v of c
          .flatMap(pointsOf)
          .flatMap((e) => [e, justBelow(e), justAbove(e), e + 0.5])) {
          const wants = readings(schema).map((open) =>
            stateIn(sourceColour(c, [[null, '']], {}, v, open)),
          );
          const mine = timelineState(m, v) ?? null;
          const wrong = mine === 'ok' ? wants.some(trouble) : same && wants.some((w) => w !== mine);
          if (wrong)
            bad.push(
              `${String(schema)} ${JSON.stringify(c)} at ${String(v)}: ${String(mine)}, not ${wants.join('/')}`,
            );
        }
      });
    }
    expect(shortest(bad)).toBeUndefined();
    expect(exact).toBeGreaterThan(500);
  }, 120_000);

  it('4,000 random overrides: no value of a series looks healthier than there, whatever is said', async () => {
    const rnd = randomInts(23);
    const cases = Array.from({ length: 4000 }, () => ({
      type: rnd(2) === 0 ? 'stat' : 'bargauge',
      defaults: {
        ...(rnd(2) === 0 ? HOT : fixed('green')),
        mappings: listOf(rnd, 3),
      },
      overrides: Array.from({ length: 1 + rnd(3) }, () => ({
        matcher: [
          { id: 'byName', options: 'a' },
          { id: 'byName', options: 'b' },
          { id: 'byRegexp', options: '/^a/' },
          { id: 'byValue', options: { op: 'gt' } },
        ][rnd(4)],
        properties: [
          rnd(4) === 0
            ? { id: 'color', value: { mode: 'fixed', fixedColor: 'green' } }
            : maps(...listOf(rnd, 3)),
        ],
      })),
    }));
    expect(new Set(cases.map((c) => JSON.stringify(c))).size).toBeGreaterThan(3500);
    const bad: string[] = [];
    for (let i = 0; i < cases.length; i += 200) {
      const some = cases.slice(i, i + 200);
      const got = await madeAll(
        some.map(({ type, ...fieldConfig }) => ({
          type,
          options: type === 'stat' ? { colorMode: 'value' } : {},
          fieldConfig,
        })),
        SCHEMAS[(i / 200) % SCHEMAS.length],
      );
      const opens = readings(SCHEMAS[(i / 200) % SCHEMAS.length] ?? null);
      some.forEach((c, k) => {
        const vis = got[k]?.vis;
        if (vis === undefined) throw new Error('no panel');
        // Of series "a", here: the last override that is of it.
        const sets = (vis.fields?.overrides ?? [])
          .filter(
            ({ match: x }) =>
              x.by === 'type' || x.name === 'a' || (x.pattern ?? '').startsWith('a'),
          )
          .map((o) => o.set);
        const list =
          sets.findLast((x) => x.mappings !== undefined)?.mappings ??
          vis.fields?.defaults?.mappings;
        const green =
          (sets.findLast((x) => x.colour !== undefined)?.colour ?? vis.fields?.defaults?.colour) !==
          undefined;
        // And there: nobody knows which of the values an override by value is for.
        const placed = c.overrides.filter((o) => o.matcher?.options !== 'b');
        const ways = [placed, placed.filter((o) => o.matcher?.id !== 'byValue')].map((os) => {
          const own1 = os.flatMap((o) => o.properties).findLast((x) => x['id'] === 'mappings');
          const mode = os.some((o) => o.properties[0]?.['id'] === 'color') ? fixed('green') : {};
          return { list: (own1?.['value'] ?? c.defaults.mappings) as Json[], mode };
        });
        const levels =
          'color' in c.defaults
            ? [[null, 'text'] as const]
            : [[null, 'green'] as const, [5, 'red'] as const];
        const points = [c.defaults.mappings, ...ways.map((w) => w.list)].flat().flatMap(pointsOf);
        for (const v of [...points, 5].flatMap((e) => [e, justBelow(e), justAbove(e)])) {
          const by = stateOf(vis.thresholds ?? null, v);
          const mine = lookOf(mappingOf(v, list), by) ?? { state: by, colourIndex: green ? 2 : 0 };
          const healthy = mine.state === 'ok' || (mine.state === null && mine.colourIndex === 2);
          const wants = ways.flatMap((w) =>
            opens.map((open) => stateIn(sourceColour(w.list, levels, w.mode, v, open))),
          );
          if (healthy && wants.some(trouble))
            bad.push(
              `${JSON.stringify(c)} at ${String(v)}: healthy, not ${wants.join('/')}\n${JSON.stringify(vis)}`,
            );
        }
      });
    }
    expect(shortest(bad)).toBeUndefined();
  }, 120_000);
});

it('5,000 random lists of labels: each text as in the source, or a note says otherwise', () => {
  const rnd = randomInts(5);
  const seen = new Set<string>();
  const one = <T>(xs: readonly T[]): T => xs[rnd(xs.length)] as T;
  const TEXTS = ['0', '1', '5', '007', '5x', 'up', 'down', 'true', '', 'a b'];
  const PATTERNS = ['.*', '/up/', '/^u/', '\\d+', '/^(up|down)$/', '/(?=u)/', '5.', '.+', '^$'];
  let same = 0;
  const bad: string[] = [];
  for (let k = 0; k < 5000; k++) {
    const all = rnd(2) === 0;
    const list = Array.from({ length: 1 + rnd(4) }, (): Json => {
      const r = {
        ...(rnd(3) === 0 ? {} : { text: one(['x', 'y', '$1', '']) }),
        ...(rnd(3) === 0 ? {} : { color: one(['green', 'red', 'orange', 'blue', 'white']) }),
      };
      const kind = rnd(5);
      if (kind === 0) return range(rnd(3), 3 + rnd(3), r);
      if (kind === 1) return special(one(['empty', 'true', 'false', 'nan', 'null']), r);
      return kind === 2 ? regex(one(PATTERNS), r) : value({ [one(TEXTS)]: r });
    });
    seen.add(JSON.stringify([all, list]));
    const got = textMappings(list, { all, ends: 'open' });
    const painted = paintMappings({ lists: [got.entries], kind: 'table' });
    const said = got.lost.length > 0 || got.labels.length > 0 || got.look.length > 0;
    if (!said) same += 1;
    const looks = textLooks(TEXTS, painted?.lists[0] ?? []);
    TEXTS.forEach((s, i) => {
      const want = sourceLabel(list, s);
      const mine = looks[i] ?? null;
      const { state: w, sure } = colourState(want.colour);
      const m = mine?.colour?.role === 'state' ? mine.colour.state : null;
      const what = `${JSON.stringify(list)} on "${s}": ${JSON.stringify(mine)}, not ${JSON.stringify(want)}`;
      // A colour that the source doesn't give it is wrong with a note too.
      if (m !== null && m !== (sure ? w : null)) bad.push(what);
      // An empty label that a pattern took has no other's look.
      if (mine !== null && s === '' && want.lost) bad.push(what);
      if (said) return;
      if ((m ?? '') !== (sure && want.colour !== '' ? w : '')) bad.push(what);
      // A blank one is a look (`empty text`), but not where it is a part.
      if ((mine?.text ?? s) !== (want.text ?? s)) bad.push(what);
    });
  }
  expect(shortest(bad)).toBeUndefined();
  expect(same).toBeGreaterThan(1000);
  expect(seen.size).toBeGreaterThan(4500);
});

/** What the source makes of a label. */
function sourceLabel(
  list: readonly Json[],
  s: string,
): { text: string | null; colour: string; lost?: boolean } {
  const of = (r: unknown) => {
    const { text = null, color = '' } = r as { text?: string; color?: string };
    return { text, colour: color };
  };
  for (const m of list) {
    const o = m['options'] as Json;
    if (m['type'] === 'value') {
      if (Object.hasOwn(o, s)) return of(o[s]);
    } else if (m['type'] === 'range') {
      const v = parseFloat(s);
      if (v >= Number(o['from']) && v <= Number(o['to'])) return of(o['result']);
    } else if (m['type'] === 'special') {
      if ((o['match'] === 'empty' && s === '') || (o['match'] === s && s !== ''))
        return of(o['result']);
    } else {
      const p = String(o['pattern']);
      const re = new RegExp(p.startsWith('/') ? p.slice(1, -1) : `^${p}$`);
      if (!re.test(s)) continue;
      const r = { ...of(o['result']), lost: p !== '^$' };
      return r.text === null ? r : { ...r, text: s.replace(re, r.text) };
    }
  }
  return { text: null, colour: '' };
}

/** The numbers of a mapping. */
function pointsOf(m: Json): number[] {
  const o = m['options'] as Json;
  if (m['type'] === 'value') return Object.keys(o).map(Number);
  return [o['from'], o['to']].filter((x): x is number => typeof x === 'number');
}

/** What the source shows `v` in: its own rules, written down apart from the converter. */
function sourceColour(
  mappings: readonly Json[],
  levels: readonly (readonly [number | null, string])[],
  mode: Json,
  v: number,
  open: number,
): string {
  let step = levels[0]?.[1] ?? '';
  for (const [from, c] of levels) if (from !== null && v >= from) step = c;
  // A colour of the panel's own is no state here: '' for one.
  const all = 'color' in mode ? '' : step;
  for (const m of mappings) {
    const o = m['options'] as Json;
    if (m['type'] === 'value') {
      const hit = o[String(v)] as { color?: string } | undefined;
      if (hit !== undefined) return hit.color ?? all;
      continue;
    }
    // Nobody knows what it takes: all, for what must not look healthy.
    if (typeof o['from'] === 'string') return (o['result'] as { color?: string }).color ?? all;
    const { from, to } = o as { from: number | null; to: number | null };
    if (v < (from ?? -open) || v > (to ?? open)) continue;
    return (o['result'] as { color?: string }).color ?? all;
  }
  return all;
}

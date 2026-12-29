/**
 * unit:import-fields, value mappings (#423; T28-005, T28-009): each kind of mapping of a source's file as ours, no value
 * healthier than there, and what is lost is said.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec, FieldMapping } from '../api/types';
import { checkBoardSpec } from '../boards/spec';
import { lookOf } from '../vis/mappedLooks';
import { mappingOf } from '../vis/mappings';
import { textLooks } from '../vis/table/textMappings';
import { stateOf } from '../vis/thresholds';
import { convertBoard } from './convert';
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

async function madeAll(panels: readonly Json[]): Promise<Made[]> {
  const board = {
    title: 'T',
    schemaVersion: 39,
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
async function made(panel: Json): Promise<Made> {
  const [one] = await madeAll([panel]);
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
    expect(blue.vis.fields?.defaults?.mappings).toBeUndefined();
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
    // Compared as a number in some releases.
    const near = await made(stat([old('one', '1.0')]));
    expect(near.vis.fields?.defaults?.mappings?.[0]?.match).toEqual(at(1));
    expect(near.codes).toEqual(['mappings']);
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

  it('a kind without fields says what it leaves out', async () => {
    const m = await made({ ...stat([value({ 0: { text: 'x' } })]), type: 'histogram' });
    expect([m.vis.fields, args(m, 'mappings')]).toEqual([undefined, { count: 1 }]);
  });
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

  it('10,000 random panels: each value has the source’s state, or a note says otherwise', async () => {
    const COLOURS = ['green', 'yellow', 'orange', 'red', 'blue', 'purple', 'white'];
    let seed = 11;
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return (seed >> 8) % n;
    };
    const pick = (): string => COLOURS[rnd(COLOURS.length)] ?? '';
    const cases = Array.from({ length: 10_000 }, () => {
      const edges = Array.from({ length: rnd(5) }, () => rnd(21) - 10).sort((a, b) => a - b);
      const levels = [null, ...edges].map((v) => [v, pick()] as const);
      const mappings = Array.from({ length: rnd(4) }, (): Json => {
        const result = {
          ...(rnd(3) === 0 ? {} : { text: 'x' }),
          ...(rnd(2) === 0 ? {} : { color: pick() }),
        };
        const a = rnd(21) - 10;
        const end = (v: number): number | null => (rnd(6) === 0 ? null : v);
        return rnd(2) === 0 ? value({ [a]: result }) : range(end(a), end(a + rnd(6)), result);
      });
      return { edges, levels, mappings, mode: rnd(8) === 0 ? fixed(pick()) : {} };
    });
    let exact = 0;
    let ranged = 0;
    for (let i = 0; i < cases.length; i += 200) {
      const some = cases.slice(i, i + 200);
      const got = await madeAll(
        some.map((c) => stat(c.mappings, { ...steps(...c.levels), ...c.mode })),
      );
      some.forEach((c, k) => {
        const m = got[k];
        if (m === undefined) throw new Error('no panel');
        if (m.verdict === 'exact') exact += 1;
        if (m.codes.includes('thresholdsMapped')) ranged += 1;
        const points = [...c.edges, ...c.mappings.flatMap(pointsOf), -99, 99];
        for (const v of points.flatMap((e) => [e, justBelow(e), justAbove(e), e + 0.5])) {
          const colour = sourceColour(c.mappings, c.levels, c.mode, v);
          const { state: s, sure } = colourState(colour);
          const want = sure ? s : null;
          const mine = look(m, v);
          const what = `${JSON.stringify(c)} at ${String(v)}: ${String(mine.state)}, not ${String(want)}`;
          const trouble = (x: string | null): boolean => x !== null && x !== 'ok';
          // A panel that is green all over has no state here.
          const plain =
            want === 'ok' &&
            mine.state === null &&
            m.vis.thresholds === undefined &&
            !m.codes.includes('thresholdsMapped');
          // A mapping never makes a value look better, whatever a note says.
          const mapped = mappingOf(v, m.vis.fields?.defaults?.mappings)?.colour !== undefined;
          if (mapped && trouble(want) && mine.state !== want) throw new Error(what);
          if (mine.state === 'ok' && trouble(want) && m.verdict === 'exact') throw new Error(what);
          if (m.verdict === 'exact' && mine.state !== want && !plain) throw new Error(what);
          // Harmless in the source is never trouble here without a word.
          if (trouble(mine.state) && !trouble(want) && m.verdict === 'exact') throw new Error(what);
        }
      });
    }
    // It says something only if many come out exact, by either way.
    expect(exact).toBeGreaterThan(5000);
    expect(ranged).toBeGreaterThan(2000);
  }, 120_000);
});

it('5,000 random lists of labels: each text as in the source, or a note says otherwise', () => {
  let seed = 5;
  const rnd = (n: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return (seed >> 8) % n;
  };
  const one = <T>(xs: readonly T[]): T => xs[rnd(xs.length)] as T;
  const TEXTS = ['0', '1', '5', '007', '5x', 'up', 'down', 'true', '', 'a b'];
  const PATTERNS = ['.*', '/up/', '/^u/', '\\d+', '/^(up|down)$/', '/(?=u)/', '5.', '.+', '^$'];
  let same = 0;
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
    const got = textMappings(list, { all });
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
      if (m !== null && m !== (sure ? w : null)) throw new Error(what);
      if (said) return;
      if ((m ?? '') !== (sure && want.colour !== '' ? w : '')) throw new Error(what);
      if ((mine?.text ?? s) !== (want.text ?? s) && want.text !== '') throw new Error(what);
    });
  }
  expect(same).toBeGreaterThan(1000);
});

/** What the source makes of a label. */
function sourceLabel(list: readonly Json[], s: string): { text: string | null; colour: string } {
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
      const r = of(o['result']);
      return r.text === null || r.text === '' ? r : { ...r, text: s.replace(re, r.text) };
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
    const { from, to } = o as { from: number | null; to: number | null };
    if ((from !== null && v < from) || (to !== null && v > to)) continue;
    return (o['result'] as { color?: string }).color ?? all;
  }
  return all;
}

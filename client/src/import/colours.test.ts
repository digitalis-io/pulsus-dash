/**
 * unit:import-colours (#888 D4; T28-009, T28-004, VIZ-142): the colours of a source are the nearest of ours in hue, one
 * override for the names of one colour, and the notes say what isn't carried over.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec, DataVisKind, FieldOverride } from '../api/types';
import { compileRegex, fullMatch } from '../vis/regexVm';
import { apartColours, cutOverrides, joinColours, mayMeet, nearColour, ownColour } from './colours';
import { convertBoard } from './convert';
import { readSource } from './read';
import type { Note } from './report';
import { colourState } from './thresholds';

const hex = (...rgb: number[]): string =>
  `#${rgb.map((n) => n.toString(16).padStart(2, '0')).join('')}`;
/** The full colour of `hue` in degrees, `light` from 0 to 1. */
const ofHue = (hue: number, light: number): string => {
  const at = (n: number): number => {
    const k = (n + hue / 30) % 12;
    return Math.round(
      255 * (light - Math.min(light, 1 - light) * Math.max(-1, Math.min(k - 3, 9 - k, 1))),
    );
  };
  return hex(at(0), at(8), at(4));
};
const own = (name: string, n: number): FieldOverride => ({
  match: { by: 'name', name },
  set: { colour: { mode: 'fixed', token: `series-${String(n)}` as 'series-1' } },
});

const joined = (list: readonly FieldOverride[], join = true): FieldOverride[] =>
  joinColours(list, join).map((x) => x.override);

async function made(panel: object): Promise<{ vis: DataPanelSpec['vis']; notes: readonly Note[] }> {
  const board = {
    title: 'T',
    schemaVersion: 39,
    panels: [
      {
        id: 1,
        title: 'P',
        gridPos: { x: 0, y: 0, w: 12, h: 8 },
        datasource: { type: 'prometheus' },
        targets: [{ refId: 'A', expr: 'sum by (a) (x)', legendFormat: '{{a}}' }],
        ...panel,
      },
    ],
  };
  const read = await readSource(JSON.stringify(board));
  if (!read.ok) throw new Error('not read');
  const [out] = convertBoard(read.board, new Map());
  const p = out?.spec.panels[0] as DataPanelSpec | undefined;
  if (out === undefined || p === undefined) throw new Error('no panel');
  return { vis: p.vis, notes: out.report.panels[0]?.notes ?? [] };
}
/** Healthy by its hue in the source, and nearest in hue to our olive. */
const LIME = hex(181, 211, 52);
const PALE_LIME = hex(200, 230, 76);
const args = (notes: readonly Note[], code: string) => notes.find((n) => n.code === code)?.args;
const fixed = (fixedColor: string) => ({ id: 'color', value: { mode: 'fixed', fixedColor } });
const byName = (options: string, ...properties: object[]) => ({
  matcher: { id: 'byName', options },
  properties,
});

describe('unit:import-colours', () => {
  it('nearest in hue: names, light and dark shades, hex and rgb', () => {
    for (const shade of ['', 'super-light-', 'light-', 'semi-dark-', 'dark-'])
      expect(
        ['blue', 'orange', 'green', 'purple', 'red', 'yellow'].map((n) => nearColour(shade + n)),
      ).toEqual(['series-1', 'series-2', 'series-3', 'series-4', 'series-6', 'series-8']);
    // Two shades of one hue, far apart in light.
    expect(nearColour(hex(5, 43, 81))).toBe('series-1');
    expect(nearColour(hex(138, 184, 255))).toBe('series-1');
    expect(nearColour(hex(110, 208, 224))).toBe('series-5');
    expect(nearColour(hex(128, 110, 183))).toBe('series-7');
    expect(nearColour('rgb(84, 183, 90)')).toBe('series-3');
    expect(nearColour(hex(191, 27, 0).toUpperCase())).toBe('series-6');
  });

  it('a yellow-green, healthy in the source, is our green and never olive, which reads as a warning', () => {
    for (const c of [LIME, PALE_LIME, 'rgb(181, 211, 52)'])
      expect(nearColour(c), c).toBe('series-3');
    // A yellow stays one.
    expect(nearColour(hex(230, 210, 30))).toBe('series-8');
  });

  it('white, grey, black and a clear one are none; other text is no colour', () => {
    for (const x of ['text', 'white', hex(255, 255, 255), hex(20, 20, 20), hex(128, 129, 130)])
      expect(nearColour(x), x).toBe('none');
    for (const x of ['', 'url(x)', 'rgba(1, 2, 3, 0)', hex(1, 2, 3, 0)])
      expect(nearColour(x), x).toBeNull();
  });

  describe('two colours of the file that are one of ours', () => {
    const tokens = (kind: DataVisKind, ...colours: string[]): (string | undefined)[] =>
      apartColours(
        colours.map((source, i) => ({
          match: { by: 'name', name: String(i) },
          set: { colour: ownColour(source, kind) ?? { mode: 'fixed', token: 'series-1' } },
          source,
        })),
        kind,
      ).map((r) => r.set.colour?.token?.slice(-1));

    it('a harmless colour never comes to read as trouble, whatever stands beside it', () => {
      const trouble = ['2', '6', '8'];
      expect(tokens('line', LIME)).toEqual(['3']);
      expect(tokens('line', PALE_LIME, LIME)).toEqual(['3', '5']);
      const beside = ['yellow', LIME, 'orange'];
      expect(tokens('line', ...beside)).toEqual(['8', '3', '2']);
      expect(tokens('line', ...beside, 'green', PALE_LIME, 'red')).toEqual([
        ...['8', '3', '2', '5', '1', '6'],
      ]);
      // Every hue that the source shows as healthy, beside every trouble and its own neighbour.
      for (let hue = 0; hue < 360; hue += 5) {
        const near = [ofHue(hue, 0.45), ofHue(hue, 0.5), ofHue(hue, 0.55)];
        if (!near.every((c) => colourState(c).sure && colourState(c).state === 'ok')) continue;
        for (const others of [[], ['yellow'], ['yellow', 'orange'], ['orange', 'red']]) {
          const got = tokens('line', ...others, ...near).slice(others.length);
          expect(
            got.filter((n) => trouble.includes(n ?? '')),
            `${String(hue)} ${others.join()}`,
          ).toEqual([]);
        }
      }
      // Where nothing harmless is left they share.
      const many = Array.from({ length: 7 }, (_, i) => ofHue(120, 0.3 + i / 20));
      expect(tokens('line', ...many).slice(5)).toEqual(['3', '3']);
    });

    it('a yellow gives way to an orange, in any order, and never becomes coral', () => {
      const yellow = hex(234, 184, 57);
      // On its own it is nearest to ochre.
      expect(tokens('line', yellow)).toEqual(['2']);
      expect(tokens('line', yellow, 'orange')).toEqual(['8', '2']);
      expect(tokens('line', 'orange', yellow)).toEqual(['2', '8']);
      expect(tokens('line', yellow, 'orange', 'red')).toEqual(['8', '2', '6']);
      // Olive is gone too: it shares ochre with the orange, which stays what it is.
      expect(tokens('line', 'yellow', yellow, 'orange')).toEqual(['8', '2', '2']);
      expect(tokens('line', 'yellow', 'light-yellow', 'orange')).toEqual(['8', '8', '2']);
      expect(tokens('line', 'yellow', 'light-yellow', 'dark-yellow')).toEqual(['8', '2', '8']);
      expect(tokens('line', 'yellow', 'light-yellow')).toEqual(['8', '2']);
    });

    it('of the others the first keeps the nearest, the next takes the nearest one that is free', () => {
      expect(tokens('line', 'green', 'light-green')).toEqual(['3', '5']);
      // One that comes later keeps its own: only a clash moves.
      expect(tokens('line', 'green', 'light-green', hex(110, 208, 224))).toEqual(['3', '1', '5']);
      // The same colour stays the same.
      expect(tokens('line', 'green', 'dark-green', 'Green ', 'dark-green')).toEqual([
        '3',
        '5',
        '3',
        '5',
      ]);
      expect(tokens('line', 'blue', 'light-blue', 'dark-blue')).toHaveLength(3);
      expect(new Set(tokens('line', 'blue', 'light-blue', 'dark-blue')).size).toBe(3);
    });

    it('a trouble never comes to read as less, and no other as trouble: they share then', () => {
      expect(tokens('line', 'red', 'dark-red')).toEqual(['6', '6']);
      expect(tokens('line', 'orange', 'dark-orange')).toEqual(['2', '6']);
      expect(tokens('line', 'orange', 'dark-orange', 'red')).toEqual(['2', '2', '6']);
      // A yellow that is nearest to our ochre is still a yellow: olive is free for it, not for the orange.
      const yellow = hex(234, 184, 57);
      expect(tokens('line', 'orange', yellow, 'red')).toEqual(['2', '8', '6']);
      const greens = ['green', 'light-green', 'dark-green', 'super-light-green', 'semi-dark-green'];
      const got = tokens('line', ...greens, hex(80, 200, 90));
      // Teal, blue, violet and magenta; the sixth shares.
      expect(new Set(got.slice(0, 5)).size).toBe(5);
      expect(got.some((n) => ['2', '6', '8'].includes(n ?? ''))).toBe(false);
      expect(got[5]).toBe('3');
    });

    it('a stat’s tiles stay within its calm colours', () => {
      const got = tokens(
        'stat',
        'green',
        'light-green',
        'dark-green',
        'blue',
        'light-blue',
        'dark-blue',
      );
      expect(got.every((n) => ['1', '3', '4', '5', '7'].includes(n ?? ''))).toBe(true);
      expect(new Set(got).size).toBe(5);
    });

    it('in a panel: told apart, without a note; past the room for overrides they share', async () => {
      const over = (n: number) => [
        ...Array.from({ length: n }, (_, i) =>
          byName(`u${String(i)}`, { id: 'unit', value: 'bytes' }),
        ),
        byName('a', fixed('green')),
        byName('b', fixed('light-green')),
      ];
      const of = (n: number) =>
        made({ type: 'timeseries', fieldConfig: { defaults: {}, overrides: over(n) } });
      const few = await of(0);
      expect(few.vis.fields?.overrides).toEqual([own('a', 3), own('b', 5)]);
      expect(args(few.notes, 'coloursShared')).toBeUndefined();
      const full = await of(31);
      expect(full.vis.fields?.overrides).toHaveLength(32);
      expect(args(full.notes, 'overridesCut')).toBeUndefined();
      expect(args(full.notes, 'coloursShared')).toEqual({ count: 2, tokens: 'green' });
      // A colour that a later override replaces takes no place.
      const again = await made({
        type: 'timeseries',
        fieldConfig: {
          defaults: {},
          overrides: [
            byName('a', fixed('green')),
            byName('a', fixed('red')),
            byName('b', fixed('light-green')),
          ],
        },
      });
      expect(again.vis.fields?.overrides).toEqual([own('a', 6), own('b', 3)]);
    });
  });

  it('names of one colour are one anchored, escaped pattern; a longer list is several', () => {
    const got = joined([own('a.b', 1), own('5xx (all)', 6), own('a|b', 1), own('c', 1)]);
    expect(got).toEqual([
      {
        match: { by: 'regex', pattern: '^(a\\.b|a\\|b|c)$' },
        set: { colour: { mode: 'fixed', token: 'series-1' } },
      },
      own('5xx (all)', 6),
    ]);
    const program = compileRegex(got[0]?.match.pattern ?? '');
    if (program === null) throw new Error('no pattern');
    const hit = (s: string): boolean => fullMatch(program, s);
    expect(['a.b', 'a|b', 'c'].every(hit)).toBe(true);
    // A name that contains one, or that an unescaped pattern would take, isn't coloured.
    expect(['a', 'axb', 'b', 'cc', 'c d', 'my c', 'a.b.c'].some(hit)).toBe(false);
    const long = Array.from({ length: 20 }, (_, i) => own(`${'n'.repeat(30)}${String(i)}`, 2));
    const several = joined(long);
    expect(several.length).toBeLessThan(5);
    for (const o of several) expect(o.match.pattern?.length).toBeLessThanOrEqual(200);
  });

  it('only neighbours are joined, so the later one still wins', () => {
    const between: FieldOverride = { match: { by: 'type', type: 'number' }, set: { decimals: 1 } };
    const list = [own('a', 1), between, own('b', 1)];
    expect(joined(list)).toEqual(list);
    expect(joined([own('a', 1), own('b', 2), own('a', 2)])).toEqual([
      { match: { by: 'regex', pattern: '^(a|b)$' }, set: own('a', 2).set },
    ]);
  });

  it('an old graph: 20 names in 7 hues are 7 overrides, before the file’s own, and say what they share', async () => {
    const hues = ['blue', 'orange', 'green', 'purple', hex(110, 208, 224), 'red', 'yellow'];
    const aliasColors = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`s${String(i)}`, hues[i % 7]]),
    );
    const old = { type: 'graph', aliasColors };
    const { vis, notes } = await made({
      ...old,
      seriesOverrides: [{ alias: 's0', color: hex(191, 27, 0) }],
    });
    const overrides = vis.fields?.overrides ?? [];
    // The file's own one comes after them and wins.
    expect(new Set(overrides.map((o) => o.set.colour?.token)).size).toBe(7);
    expect(overrides).toHaveLength(7);
    expect(overrides.find((o) => o.match.pattern?.includes('s0') === true)?.set.colour?.token).toBe(
      'series-6',
    );
    // Red and the dark red are one of ours.
    expect(args(notes, 'coloursShared')).toEqual({ count: 2, tokens: 'coral' });
    expect(args(notes, 'lineOption')).toBeUndefined();
    const each = await made({ type: 'graph', aliasColors: { a: 'red', b: 'blue', old: 'green' } });
    // A name that no series has any more stays.
    expect(each.vis.fields?.overrides).toEqual([own('a', 6), own('b', 1), own('old', 3)]);
    expect(each.notes.some((n) => n.code === 'coloursShared')).toBe(false);
  });

  it('a colour that is none, and a scheme, are said and not written', async () => {
    const { vis, notes } = await made({
      type: 'timeseries',
      fieldConfig: {
        defaults: {},
        overrides: [
          byName('a', fixed('text')),
          byName('b', { id: 'color', value: { mode: 'palette-classic' } }),
          byName('c', fixed('blue'), { id: 'unit', value: 'bytes' }),
          { matcher: { id: 'byValue', options: {} }, properties: [fixed('blue')] },
        ],
      },
    });
    expect(vis.fields?.overrides).toEqual([
      { match: { by: 'name', name: 'c' }, set: { unit: { id: 'bytes' }, ...own('c', 1).set } },
    ]);
    expect(args(notes, 'overrideDropped')).toEqual({ count: 3, what: 'color (3)' });
    // The numbers are the source's.
    expect(notes.some((n) => n.level === 'approximated')).toBe(false);
  });

  it('one colour for all: a stat’s tiles, and by an override the bars', async () => {
    const all = (type: string, fixedColor: string, options: object = {}) =>
      made({
        type,
        options,
        fieldConfig: { defaults: { color: { mode: 'fixed', fixedColor } }, overrides: [] },
      });
    const stat = await all('stat', 'blue', { colorMode: 'value' });
    expect(stat.vis.fields?.defaults?.colour?.token).toBe('series-1');
    expect(stat.vis.thresholds).toBeUndefined();
    expect(args(stat.notes, 'lineOption')).toBeUndefined();
    // Our tiles take no red: it would read as failing.
    const red = await all('stat', 'red', { colorMode: 'value' });
    expect(red.vis.fields).toBeUndefined();
    expect(args(red.notes, 'lineOption')).toEqual({ what: 'color fixed red' });
    // Figures in the text's colour.
    const plain = await all('stat', 'text', { colorMode: 'value' });
    expect(plain.vis.options?.colourMode).toBe('none');
    expect(args(plain.notes, 'lineOption')).toBeUndefined();
    const ground = await all('stat', 'text', { colorMode: 'background' });
    expect(args(ground.notes, 'lineOption')).toEqual({ what: 'color fixed text' });
    for (const type of ['bargauge', 'barchart', 'piechart', 'timeseries']) {
      const { vis, notes } = await all(type, 'green');
      // A bar gauge has a colour for all of its bars, as a stat has.
      expect(vis.fields, type).toEqual(
        type === 'bargauge'
          ? { defaults: own('', 3).set }
          : { overrides: [{ match: { by: 'type', type: 'number' }, set: own('', 3).set }] },
      );
      expect(args(notes, 'lineOption'), type).toBeUndefined();
    }
    // A gauge is coloured by state alone here.
    const gauge = await all('gauge', 'green');
    expect(gauge.vis.fields).toBeUndefined();
    expect(args(gauge.notes, 'lineOption')).toEqual({ what: 'color fixed green' });
  });

  it('where thresholds colour the tiles, a colour that would not show is said, not written', async () => {
    const { vis, notes } = await made({
      type: 'stat',
      options: { colorMode: 'background' },
      fieldConfig: {
        defaults: {
          color: { mode: 'thresholds' },
          thresholds: {
            mode: 'absolute',
            steps: [
              { color: 'green', value: null },
              { color: 'red', value: 80 },
            ],
          },
        },
        overrides: [
          byName('a', fixed('blue'), { id: 'unit', value: 'bytes' }),
          byName('b', fixed('blue')),
        ],
      },
    });
    expect(vis.thresholds?.steps).toHaveLength(1);
    expect(vis.fields?.overrides).toEqual([
      { match: { by: 'name', name: 'a' }, set: { unit: { id: 'bytes' } } },
    ]);
    expect(args(notes, 'overrideDropped')).toEqual({ count: 2, what: 'color (2)' });
  });

  const RED = {
    mode: 'absolute',
    steps: [
      { color: 'green', value: null },
      { color: 'red', value: 80 },
    ],
  };
  const back = { id: 'color', value: { mode: 'thresholds' } };

  it('an override back on thresholds: no colour for its field, and its states are said', async () => {
    for (const type of ['stat', 'bargauge', 'gauge', 'barchart', 'piechart', 'timeseries']) {
      // These have the panel's thresholds as the field's own (T28-003).
      const takes = ['stat', 'bargauge', 'gauge'].includes(type);
      const panel = (...overrides: object[]) =>
        made({
          type,
          fieldConfig: {
            defaults: { color: { mode: 'fixed', fixedColor: 'green' }, thresholds: RED },
            overrides,
          },
        });
      const { vis, notes } = await panel(byName('a', back));
      if (takes) {
        expect(vis.fields?.overrides?.at(-1)?.set, type).toEqual({
          thresholds: { direction: 'above', steps: [{ value: 80, state: 'failing', label: '' }] },
        });
        expect(args(notes, 'overrideValues'), type).toBeUndefined();
      } else {
        expect(vis.fields, type).toBeUndefined();
        expect(args(notes, 'overrideValues'), type).toEqual({ count: 1, what: 'color thresholds' });
        expect(args(notes, 'lineOption'), type).toEqual({ what: 'color fixed green' });
      }
      // A field that gets a fixed colour after all has no states to lose.
      const again = await panel(byName('a', back), byName('a', fixed('blue')));
      expect(args(again.notes, 'overrideValues'), type).toBeUndefined();
    }
    // Every kind that has overrides in a file, one without colours here too.
    const map = await made({
      type: 'state-timeline',
      fieldConfig: {
        defaults: { color: { mode: 'palette-classic' }, thresholds: RED },
        overrides: [byName('a', back)],
      },
    });
    expect(args(map.notes, 'overrideValues')).toEqual({ count: 1, what: 'color thresholds' });
    // Steps of the override's own, and steps that say nothing.
    const own1 = { id: 'thresholds', value: RED };
    const mine = await made({
      type: 'timeseries',
      fieldConfig: { defaults: {}, overrides: [byName('a', back, own1)] },
    });
    expect(args(mine.notes, 'overrideValues')).toEqual({
      count: 2,
      what: 'thresholds, color thresholds',
    });
    const calm = await made({
      type: 'timeseries',
      fieldConfig: {
        defaults: { thresholds: { mode: 'absolute', steps: [{ color: 'green', value: null }] } },
        overrides: [byName('a', back)],
      },
    });
    expect(args(calm.notes, 'overrideValues')).toBeUndefined();
    expect(args(calm.notes, 'overrideDropped')).toEqual({ count: 1, what: 'color' });
  });

  it('a colour that a later override takes away is not written; the others are', async () => {
    const { vis } = await made({
      type: 'timeseries',
      fieldConfig: {
        defaults: { thresholds: RED },
        overrides: [
          byName('abc', fixed('green')),
          byName('x', fixed('green')),
          { matcher: { id: 'byRegexp', options: '/^a/' }, properties: [back] },
        ],
      },
    });
    expect(vis.fields?.overrides).toEqual([own('x', 3)]);
  });

  it('which matchers can be of one field', () => {
    const n = (name: string) => ({ by: 'name' as const, name });
    const re = (pattern: string) => ({ by: 'regex' as const, pattern });
    const q = (ref: 'A' | 'B') => ({ by: 'query' as const, ref });
    expect(mayMeet(n('a'), n('a'))).toBe(true);
    expect(mayMeet(n('a'), n('b'))).toBe(false);
    expect(mayMeet(n('ab'), re('a.*'))).toBe(true);
    expect(mayMeet(re('b.*'), n('ab'))).toBe(false);
    expect(mayMeet(q('A'), q('B'))).toBe(false);
    expect(mayMeet(q('A'), n('a'))).toBe(true);
    expect(mayMeet(re('a.*'), re('b.*'))).toBe(true);
    expect(mayMeet(null, n('a'))).toBe(true);
  });

  it('shared colours are those that are written; dropped ones are counted by name', async () => {
    const two = [byName('a', fixed('blue')), byName('b', fixed('light-blue'))];
    const judged = await made({
      type: 'stat',
      fieldConfig: { defaults: { color: { mode: 'thresholds' }, thresholds: RED }, overrides: two },
    });
    expect(judged.vis.fields).toBeUndefined();
    expect(args(judged.notes, 'coloursShared')).toBeUndefined();
    expect(args(judged.notes, 'overrideDropped')).toEqual({ count: 2, what: 'color (2)' });
    const elsewhere = await made({
      type: 'timeseries',
      fieldConfig: {
        defaults: {},
        overrides: [
          byName('a', fixed('blue')),
          { matcher: { id: 'byFrameRefID', options: 'Z' }, properties: [fixed('light-blue')] },
          { matcher: { id: 'byValue', options: {} }, properties: [fixed('dark-blue')] },
        ],
      },
    });
    expect(args(elsewhere.notes, 'coloursShared')).toBeUndefined();
  });

  it('figures in the text’s colour leave no room for a tile’s own: it is said', async () => {
    const { vis, notes } = await made({
      type: 'stat',
      options: { colorMode: 'value' },
      fieldConfig: {
        defaults: { color: { mode: 'fixed', fixedColor: 'text' } },
        overrides: [byName('a', fixed('blue'))],
      },
    });
    expect(vis.options?.colourMode).toBe('none');
    expect(vis.fields).toBeUndefined();
    expect(args(notes, 'overrideDropped')).toEqual({ count: 1, what: 'color' });
  });

  it('over 32: units and axes first, and the colours that do not fit are said', async () => {
    const long = Array.from({ length: 120 }, (_, i) => `${'n'.repeat(120)}${String(i)}`);
    const { vis, notes } = await made({
      type: 'graph',
      aliasColors: Object.fromEntries(long.map((n) => [n, 'blue'])),
      yaxes: [{ format: 'short' }, { format: 'bytes' }],
      seriesOverrides: [{ alias: 'free', yaxis: 2 }],
    });
    const all = vis.fields?.overrides ?? [];
    expect(all).toHaveLength(32);
    expect(all.at(-1)).toEqual({
      match: { by: 'name', name: 'free' },
      set: { axisPlacement: 'right', unit: { id: 'bytes' } },
    });
    // Said, and the panel isn't exact: some series lost a colour for want of room.
    expect(args(notes, 'overridesCut')).toEqual({ count: 89 });
    expect(args(notes, 'overrideDropped')).toEqual({ count: 89, what: 'color (89)' });
    const others = Array.from({ length: 40 }, (_, i) => ({
      match: { by: 'name' as const, name: String(i) },
      set: { decimals: 1 },
    }));
    const cut = cutOverrides(joinColours([...others, own('a', 1)], true), 32);
    expect([cut.kept.length, cut.colours, cut.cut]).toEqual([32, 1, 9]);
  });

  it('names in label form, or that ours may not have, stay names', async () => {
    const [x, y] = ['{instance="a", job="j"}', '{instance="b", job="j"}'];
    expect(joined([own(x, 1), own(y, 1)])).toEqual([own(x, 1), own(y, 1)]);
    const bar = (legendFormat: string | undefined) =>
      made({
        type: 'bargauge',
        targets: [
          { refId: 'A', expr: 'up', ...(legendFormat === undefined ? {} : { legendFormat }) },
        ],
        fieldConfig: {
          defaults: {},
          overrides: [byName('a', fixed('blue')), byName('b', fixed('blue'))],
        },
      });
    expect((await bar(undefined)).vis.fields?.overrides).toEqual([own('a', 1), own('b', 1)]);
    expect((await bar('{{instance}}')).vis.fields?.overrides).toHaveLength(1);
  });

  const DOWN = (key: string, color?: string) => ({
    type: 'value',
    options: { [key]: { text: 'DOWN', index: 0, ...(color === undefined ? {} : { color }) } },
  });
  const KINDS = ['stat', 'bargauge', 'barchart', 'piechart', 'timeseries'];
  const noColour = (vis: DataPanelSpec['vis'], name: string): boolean =>
    vis.fields?.defaults?.colour === undefined &&
    (vis.fields?.overrides ?? []).every(
      (o) => o.set.colour === undefined || (o.match.by === 'name' && o.match.name !== name),
    );
  const uncertain = (notes: readonly Note[]): boolean =>
    notes.some((n) => n.level === 'approximated' && /mappings|overrideValues/.test(n.code));

  it('a mapping with a colour that is lost: no colour of its own under it, on every kind', async () => {
    const maps = [
      DOWN(String(1e21), 'red'),
      { type: 'range', options: { from: 1e16, to: 1e17, result: { text: 'x', color: 'red' } } },
      { type: 'special', options: { match: 'nan', result: { color: 'red' } } },
    ];
    for (const type of KINDS)
      for (const map of maps) {
        const panel = (defaults: object, ...overrides: object[]) =>
          made({ type, fieldConfig: { defaults, overrides } });
        const green = { color: { mode: 'fixed', fixedColor: 'green' } };
        const what = `${type} ${map.type}`;
        // The panel's mappings: for its one colour, and for one of an override.
        for (const p of [
          await panel({ ...green, mappings: [map] }),
          await panel({ mappings: [map] }, byName('a', fixed('green'))),
        ]) {
          expect(noColour(p.vis, 'a'), what).toBe(true);
          expect(uncertain(p.notes), what).toBe(true);
        }
        // An override's: before and after the colour, in the same one, and under the panel's.
        const mapped = { id: 'mappings', value: [map] };
        const re = { matcher: { id: 'byRegexp', options: '/^a/' }, properties: [mapped] };
        for (const xs of [
          [byName('a', fixed('green'), mapped)],
          [byName('a', fixed('green')), byName('a', mapped)],
          [byName('a', mapped), byName('a', fixed('green'))],
          [re, byName('a', fixed('green'))],
          [byName('a', fixed('green')), re],
        ]) {
          const p = await panel({}, ...xs, byName('b', fixed('blue')));
          expect(noColour(p.vis, 'a'), what).toBe(true);
          expect(uncertain(p.notes), what).toBe(true);
          // Another series keeps its own.
          expect(
            p.vis.fields?.overrides?.some((o) => o.match.name === 'b'),
            what,
          ).toBe(true);
        }
        const under = await panel(green, byName('a', mapped));
        expect(noColour(under.vis, 'a'), what).toBe(true);
        expect(uncertain(under.notes), what).toBe(true);
      }
  });

  it('a mapping without a colour, or of no value alone, takes none away', async () => {
    const none = { type: 'special', options: { match: 'null', result: { color: 'red' } } };
    for (const map of [DOWN('0'), none, DOWN('null', 'red')]) {
      const { vis } = await made({
        type: 'stat',
        fieldConfig: {
          defaults: { color: { mode: 'fixed', fixedColor: 'green' }, mappings: [map] },
          overrides: [],
        },
      });
      expect(vis.fields?.defaults?.colour?.token).toBe('series-3');
    }
  });

  describe('a stat with one step', () => {
    const step = (color: string) => ({
      thresholds: { mode: 'absolute', steps: [{ value: null, color }] },
    });
    const stat = async (color: string, more: object = {}, options: object = {}) => {
      const { overrides = [], ...defaults } = more as { overrides?: object[] };
      return made({
        type: 'stat',
        options: { colorMode: 'value', ...options },
        fieldConfig: { defaults: { ...step(color), ...defaults }, overrides },
      });
    };
    const codes = (x: { notes: readonly Note[] }) => x.notes.map((n) => n.code);
    const colour = (x: { vis: DataPanelSpec['vis'] }) => x.vis.fields?.defaults?.colour?.token;

    it('in a colour that is no state: it is the panel’s one colour, and nothing is said', async () => {
      for (const [color, token] of [
        ['blue', 'series-1'],
        ['purple', 'series-4'],
        ['light-blue', 'series-1'],
      ] as const)
        for (const mode of [{}, { color: { mode: 'thresholds' } }]) {
          const x = await stat(color, mode);
          expect(colour(x), color).toBe(token);
          expect(x.vis.options?.colourMode, color).not.toBe('none');
          expect(x.vis.thresholds).toBeUndefined();
          expect(codes(x), color).not.toContain('fixedColour');
        }
      const ground = await stat('blue', {}, { colorMode: 'background' });
      expect([colour(ground), ground.vis.options?.colourMode]).toEqual(['series-1', 'background']);
    });

    it('without a hue: its figures are in the text’s colour, and a ground is said', async () => {
      const x = await stat('white');
      expect([x.vis.options?.colourMode, x.vis.fields]).toEqual(['none', undefined]);
      expect(codes(x)).not.toContain('fixedColour');
      expect(args(x.notes, 'lineOption')).toBeUndefined();
      const ground = await stat('text', {}, { colorMode: 'background' });
      expect(ground.vis.options?.colourMode).toBe('none');
      expect(args(ground.notes, 'lineOption')).toEqual({ what: 'color thresholds text' });
    });

    it('a state stays what it is: green says nothing, red is said', async () => {
      const green = await stat('green');
      expect([green.vis.fields, green.vis.options?.colourMode === 'none']).toEqual([
        undefined,
        false,
      ]);
      expect(codes(green)).not.toContain('fixedColour');
      const red = await stat('red');
      expect(red.vis.fields).toBeUndefined();
      expect(codes(red)).toContain('thresholdsConstant');
    });

    it('figures without a colour, two steps, or another kind: as before', async () => {
      const none = await stat('blue', {}, { colorMode: 'none' });
      expect([none.vis.fields, none.vis.options?.colourMode]).toEqual([undefined, 'none']);
      const two = {
        thresholds: {
          mode: 'absolute',
          steps: [
            { value: null, color: 'blue' },
            { value: 5, color: 'purple' },
          ],
        },
      };
      const x = await stat('blue', two);
      expect(x.vis.fields?.defaults?.colour).toBeUndefined();
      expect(codes(x)).toEqual(['thresholdsMapped']);
      const gauge = await made({ type: 'gauge', fieldConfig: { defaults: step('blue') } });
      expect(gauge.vis.fields).toBeUndefined();
      expect(codes(gauge)).toContain('fixedColour');
    });

    it('no colour where an override or a mapping brings one', async () => {
      const red = { id: 'thresholds', value: RED };
      const LOST = { type: 'special', options: { match: 'nan', result: { color: 'red' } } };
      const cases: [string, object][] = [
        ['a mapped red that is lost', { mappings: [LOST] }],
        [
          'a mapped red of one, lost',
          { overrides: [byName('a', { id: 'mappings', value: [LOST] })] },
        ],
        [
          'the same, by an unknown matcher',
          { overrides: [{ matcher: { id: 'byValue' }, properties: [back, red] }] },
        ],
        ['a red', { overrides: [byName('a', fixed('red'))] }],
        [
          'a scale by value',
          { overrides: [byName('a', { id: 'color', value: { mode: 'continuous-GrYlRd' } })] },
        ],
      ];
      for (const [name, more] of cases)
        for (const color of ['blue', 'white']) {
          const x = await stat(color, more);
          expect(colour(x), `${color}, ${name}`).toBeUndefined();
          expect(x.vis.options?.colourMode, `${color}, ${name}`).not.toBe('none');
          expect(codes(x), `${color}, ${name}`).toContain('fixedColour');
        }
      // Steps of its own stand beside the panel's colour, since a state goes before it (T28-003).
      for (const own2 of [[red], [back, red]]) {
        const x = await stat('blue', { overrides: [byName('a', ...own2)] });
        expect(colour(x)).toBe('series-1');
        expect(x.vis.fields?.overrides?.[0]?.set.thresholds?.steps).toHaveLength(1);
        expect(codes(x)).toEqual([]);
        const white = await stat('white', { overrides: [byName('a', ...own2)] });
        expect(white.vis.options?.colourMode).not.toBe('none');
      }
      // One that has a place shows over it, and over figures in the text's colour.
      const mapped = await stat('blue', { mappings: [DOWN('0', 'red')] });
      expect(colour(mapped)).toBe('series-1');
      const white = await stat('white', { mappings: [DOWN('0', 'red')] });
      expect(white.vis.options?.colourMode).not.toBe('none');
      // Another colour of one series goes over the panel's.
      const own1 = await stat('blue', { overrides: [byName('a', fixed('green'))] });
      expect(own1.vis.fields).toEqual({
        defaults: { colour: { mode: 'fixed', token: 'series-1' } },
        overrides: [own('a', 3)],
      });
      // A unit of one series is no colour.
      const unit = { overrides: [byName('a', { id: 'unit', value: 'bytes' })] };
      expect(colour(await stat('blue', unit))).toBe('series-1');
      expect((await stat('white', unit)).vis.options?.colourMode).toBe('none');
    });
  });

  it('bars that are rows of a table: no one colour over states, mappings or another colour', async () => {
    const rows = (...properties: object[]) =>
      made({
        type: 'barchart',
        targets: [
          { refId: 'A', expr: 'sum by (a) (x)', format: 'table', instant: true, range: false },
        ],
        fieldConfig: {
          defaults: { color: { mode: 'fixed', fixedColor: 'green' }, thresholds: RED },
          overrides: properties.length === 0 ? [] : [byName('Value', ...properties)],
        },
      });
    expect((await rows()).vis.fields?.overrides).toHaveLength(1);
    for (const p of [back, { id: 'mappings', value: [DOWN('0', 'red')] }, fixed('red')])
      expect((await rows(p)).vis.fields).toBeUndefined();
  });

  it('a look alone takes away what it surely covers; states what they may', async () => {
    const re = (options: string, p: object) => ({
      matcher: { id: 'byRegexp', options },
      properties: [p],
    });
    const line = (...overrides: object[]) =>
      made({ type: 'timeseries', fieldConfig: { defaults: { thresholds: RED }, overrides } });
    const near = hex(249, 226, 210);
    // Nothing says that the two patterns are of one series.
    const two = await line(re('/.*sda_.*/', fixed('blue')), re('/.*sde3.*/', fixed(near)));
    expect(two.vis.fields?.overrides).toHaveLength(1);
    expect((await line(re('/.*sda_.*/', fixed('blue')), re('/.*sde3.*/', back))).vis.fields).toBe(
      undefined,
    );
    // The same matcher, and a name that the pattern matches.
    for (const xs of [
      [re('/^a/', fixed('blue')), re('/^a/', fixed(near))],
      [byName('ab', fixed('blue')), re('/^a/', fixed(near))],
      [
        byName('a', fixed('blue')),
        byName('a', { id: 'color', value: { mode: 'palette-classic' } }),
      ],
    ])
      expect((await line(...xs)).vis.fields, JSON.stringify(xs)).toBeUndefined();
  });

  it('red that has no place here, or of values that nobody knows, is never under green', async () => {
    const green = { color: { mode: 'fixed', fixedColor: 'green' } };
    // A stat takes no red.
    const stat = await made({
      type: 'stat',
      fieldConfig: { defaults: green, overrides: [byName('a', fixed('red'))] },
    });
    expect(stat.vis.fields).toBeUndefined();
    const scale = { id: 'color', value: { mode: 'continuous-GrYlRd' } };
    for (const type of KINDS) {
      const byValue = await made({
        type,
        fieldConfig: {
          defaults: green,
          overrides: [{ matcher: { id: 'byValue', options: {} }, properties: [fixed('red')] }],
        },
      });
      expect(byValue.vis.fields, type).toBeUndefined();
      expect(args(byValue.notes, 'overrideValues'), type).toEqual({ count: 1, what: 'color' });
      const scaled = await made({
        type,
        fieldConfig: { defaults: green, overrides: [byName('a', scale)] },
      });
      // A bar gauge has scales by value.
      expect(scaled.vis.fields, type).toEqual(
        type === 'bargauge'
          ? {
              defaults: { colour: { mode: 'fixed', token: 'series-3' } },
              overrides: [{ match: { by: 'name', name: 'a' }, set: { colour: { mode: 'value' } } }],
            }
          : undefined,
      );
    }
  });

  // #422 part E: every scheme of the source is our one ramp on a bar gauge.
  describe('a bar gauge by value', () => {
    const VALUE = { mode: 'value' };
    const SCALE = { mode: 'continuous-GrYlRd' };
    const scale = { id: 'color', value: SCALE };
    const bars = (defaults: object, ...overrides: object[]) =>
      made({ type: 'bargauge', fieldConfig: { defaults, overrides } });
    const codes = (x: { readonly notes: readonly Note[] }) => x.notes.map((n) => [n.level, n.code]);

    it('every scheme, whatever its steps say; the note is of the look', async () => {
      for (const mode of [
        'continuous-GrYlRd',
        'continuous-RdYlGr',
        'continuous-BlYlRd',
        'continuous-blues',
        'continuous-reds',
        'continuous-viridis',
      ]) {
        const x = await bars({ color: { mode }, thresholds: RED });
        expect(x.vis.fields, mode).toEqual({ defaults: { colour: VALUE } });
        expect(x.vis.thresholds, mode).toBeUndefined();
        expect(codes(x), mode).toEqual([['look', 'colourScale']]);
        expect(args(x.notes, 'colourScale')).toEqual({ mode });
      }
      // No other kind has it.
      for (const type of ['stat', 'gauge', 'barchart', 'piechart', 'timeseries']) {
        const x = await made({ type, fieldConfig: { defaults: { color: SCALE } } });
        expect(JSON.stringify(x.vis), type).not.toContain('"mode":"value"');
        expect(args(x.notes, 'colourByValue'), type).toEqual(SCALE);
      }
    });

    it('one series, beside the panel’s colour and the other way round', async () => {
      const one = await bars({ color: { mode: 'palette-classic' } }, byName('a', scale));
      expect(one.vis.fields).toEqual({
        overrides: [{ match: { by: 'name', name: 'a' }, set: { colour: VALUE } }],
      });
      expect(codes(one)).toEqual([['look', 'colourScale']]);
      const but = await bars({ color: SCALE }, byName('a', fixed('blue')));
      expect(but.vis.fields).toEqual({
        defaults: { colour: VALUE },
        overrides: [own('a', 1)],
      });
      // Names of one colour share an override, those by value too.
      const names = await bars(
        {},
        byName('a', scale),
        byName('b', scale),
        byName('c', fixed('red')),
      );
      expect(names.vis.fields?.overrides).toEqual([
        { match: { by: 'regex', pattern: '^(a|b)$' }, set: { colour: VALUE } },
        own('c', 6),
      ]);
    });

    it('under states it is said, not written; a series back on thresholds has them', async () => {
      const judged = await bars(
        { color: { mode: 'thresholds' }, thresholds: RED },
        byName('a', scale),
      );
      expect(judged.vis.thresholds?.steps).toHaveLength(1);
      expect(judged.vis.fields).toBeUndefined();
      expect(args(judged.notes, 'overrideDropped')).toEqual({ count: 1, what: 'color' });
      expect(args(judged.notes, 'colourScale')).toBeUndefined();
      const mine = await bars({ color: SCALE, thresholds: RED }, byName('a', back));
      expect(mine.vis.fields?.defaults).toEqual({ colour: VALUE });
      expect(mine.vis.fields?.overrides?.[0]?.set.thresholds?.steps).toHaveLength(1);
      expect(mine.vis.thresholds).toBeUndefined();
    });

    it('of a series that nobody knows it takes every colour away, as a red may be among them', async () => {
      const x = await bars(
        { color: { mode: 'fixed', fixedColor: 'green' } },
        { matcher: { id: 'byValue', options: {} }, properties: [scale] },
      );
      expect(x.vis.fields).toBeUndefined();
    });

    it('a mapping’s lost colour takes it away, and it is said', async () => {
      const LOST = { type: 'special', options: { match: 'nan', result: { color: 'red' } } };
      const x = await bars({ color: SCALE, mappings: [LOST] });
      expect(x.vis.fields?.defaults?.colour).toBeUndefined();
      expect(args(x.notes, 'colourByValue')).toEqual(SCALE);
      expect(args(x.notes, 'colourScale')).toBeUndefined();
    });
  });

  it('a colour that is cut leaves no earlier one in its place, and the panel is not exact', async () => {
    const units = Array.from({ length: 31 }, (_, i) =>
      byName(`u${String(i)}`, { id: 'unit', value: 'bytes' }),
    );
    const { vis, notes } = await made({
      type: 'timeseries',
      fieldConfig: {
        defaults: {},
        overrides: [
          {
            matcher: { id: 'byRegexp', options: '/.*/' },
            properties: [fixed('green'), { id: 'unit', value: 's' }],
          },
          ...units,
          byName('a', fixed('red')),
        ],
      },
    });
    const all = vis.fields?.overrides ?? [];
    expect(all).toHaveLength(32);
    expect(all.some((o) => o.set.colour !== undefined)).toBe(false);
    expect(all[0]?.set.unit).toEqual({ id: 'seconds' });
    expect(args(notes, 'overridesCut')).toEqual({ count: 1 });
    expect(args(notes, 'overrideDropped')).toEqual({ count: 2, what: 'color (2)' });
  });

  it('cut at random, a field has the colour it had or none', () => {
    let x = 7;
    const r = (n: number): number => {
      x = (Math.imul(x, 1_103_515_245) + 12_345) & 0x7fffffff;
      return (x >>> 8) % n;
    };
    const names = ['a', 'b', 'ab', 'c'];
    const program = (p: string) => compileRegex(p);
    const hits = (o: FieldOverride, name: string): boolean => {
      if (o.match.by === 'name') return o.match.name === name;
      const p = program(o.match.pattern ?? '');
      return p !== null && fullMatch(p, name);
    };
    const colourOf = (all: readonly FieldOverride[], name: string) =>
      all.findLast((o) => o.set.colour !== undefined && hits(o, name))?.set.colour?.token;
    for (let n = 0; n < 2_000; n++) {
      const reads = Array.from({ length: 2 + r(9) }, (): FieldOverride => {
        const colour = own('', 1 + r(8)).set;
        const match: FieldOverride['match'] =
          r(2) === 0
            ? { by: 'name', name: names[r(4)] ?? 'a' }
            : { by: 'regex', pattern: ['a.*', '.*b', '.*', 'c'][r(4)] ?? '.*' };
        const set = [colour, { decimals: 1 }, { ...colour, decimals: 1 }][r(3)] ?? colour;
        return { match, set };
      });
      const all = joinColours(reads, r(2) === 0);
      const max = 1 + r(6);
      const cut = cutOverrides(all, max);
      const kept = cut.kept.map((k) => k.override);
      expect(kept.length).toBeLessThanOrEqual(max);
      for (const name of names) {
        const now = colourOf(kept, name);
        if (now !== undefined) expect(now).toBe(colourOf(reads, name));
      }
    }
  });
});

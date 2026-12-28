/**
 * unit:import-colours (#888 D4; T28-009, T28-004, VIZ-142): the colours of a source are the nearest of ours in hue, one
 * override for the names of one colour, and the notes say what isn't carried over.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec, FieldOverride } from '../api/types';
import { compileRegex, fullMatch } from '../vis/regexVm';
import { joinColours, nearColour } from './colours';
import { convertBoard } from './convert';
import { readSource } from './read';
import type { Note } from './report';

const hex = (...rgb: number[]): string =>
  `#${rgb.map((n) => n.toString(16).padStart(2, '0')).join('')}`;
const own = (name: string, n: number): FieldOverride => ({
  match: { by: 'name', name },
  set: { colour: { mode: 'fixed', token: `series-${String(n)}` as 'series-1' } },
});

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

  it('white, grey, black and a clear one are none; other text is no colour', () => {
    for (const x of ['text', 'white', hex(255, 255, 255), hex(20, 20, 20), hex(128, 129, 130)])
      expect(nearColour(x), x).toBe('none');
    for (const x of ['', 'url(x)', 'rgba(1, 2, 3, 0)', hex(1, 2, 3, 0)])
      expect(nearColour(x), x).toBeNull();
  });

  it('names of one colour are one anchored, escaped pattern; a longer list is several', () => {
    const got = joinColours([own('a.b', 1), own('5xx (all)', 6), own('a|b', 1), own('c', 1)]);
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
    const several = joinColours(long);
    expect(several.length).toBeLessThan(5);
    for (const o of several) expect(o.match.pattern?.length).toBeLessThanOrEqual(200);
  });

  it('only neighbours are joined, so the later one still wins', () => {
    const between: FieldOverride = { match: { by: 'type', type: 'number' }, set: { decimals: 1 } };
    const list = [own('a', 1), between, own('b', 1)];
    expect(joinColours(list)).toEqual(list);
    expect(joinColours([own('a', 1), own('b', 2), own('a', 2)])).toEqual([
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
          { matcher: { id: 'byValue', options: {} }, properties: [fixed('red')] },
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
      expect(vis.fields?.overrides, type).toEqual([
        { match: { by: 'type', type: 'number' }, set: own('', 3).set },
      ]);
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
    expect(args(notes, 'overrideDropped')).toEqual({ count: 2, what: 'color' });
  });
});

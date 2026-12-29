/**
 * unit:import-colours (#888; T28-009, T28 §4.3): a colour for a name that no series of the panel can have is not
 * carried over, takes none of our colours and isn't said. Where the names aren't surely known, everything stays.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec, FieldOverride } from '../api/types';
import { convertBoard } from './convert';
import { readSource } from './read';
import type { Note } from './report';

const NAMES = ['RAM Total', 'RAM Used', 'RAM Cache + Buffer', 'RAM Free', 'SWAP Used'];
const GREEN = '#7EB26D';
const PALE = '#E0F9D7';
const query = (legendFormat: string, i = 0, more: object = {}) => ({
  refId: String.fromCharCode(65 + i),
  expr: `sum(x${String(i)})`,
  format: 'time_series',
  legendFormat,
  ...more,
});
const colour = (options: unknown, fixedColor: string, id = 'byName', ...more: object[]) => ({
  matcher: { id, options },
  properties: [{ id: 'color', value: { mode: 'fixed', fixedColor } }, ...more],
});

async function made(panel: object, more: object = {}) {
  const read = await readSource(
    JSON.stringify({
      title: 'T',
      schemaVersion: 39,
      panels: [
        {
          id: 1,
          title: 'P',
          type: 'timeseries',
          gridPos: { x: 0, y: 0, w: 12, h: 8 },
          datasource: { type: 'prometheus' },
          ...panel,
        },
      ],
      ...more,
    }),
  );
  if (!read.ok) throw new Error('not read');
  const [out] = convertBoard(read.board, new Map());
  const p = out?.spec.panels[0] as DataPanelSpec | undefined;
  if (out === undefined || p === undefined) throw new Error('no panel');
  return { overrides: p.vis.fields?.overrides ?? [], notes: out.report.panels[0]?.notes ?? [] };
}
const tokenOf = (xs: readonly FieldOverride[], name: string): string | undefined =>
  xs.find(({ match: m }) =>
    m.by === 'name' ? m.name === name : new RegExp(m.pattern ?? '^$').test(name),
  )?.set.colour?.token;
const said = (notes: readonly Note[], code: string): boolean => notes.some((n) => n.code === code);

/** Colours for `a`, which is there, and for `gone`, in a panel of `queries`; whether that of `gone` is dropped. */
async function drops(gone: string, queries: readonly object[], panel: object = {}, more?: object) {
  const { overrides } = await made(
    {
      targets: queries,
      fieldConfig: { defaults: {}, overrides: [colour(gone, GREEN), colour('a', 'blue')] },
      ...panel,
    },
    more,
  );
  expect(tokenOf(overrides, 'a')).toBe('series-1');
  return tokenOf(overrides, gone) === undefined;
}

describe('unit:import-colours, names that no series has', () => {
  it('an old graph with colours left over from old queries: its five series have five colours', async () => {
    const left = ['Apps', 'Slab', 'Buffers', 'Cached', 'Committed', 'Inactive', 'Mapped', 'Swap'];
    const hues = [
      '#629E51',
      '#1F78C1',
      '#BA43A9',
      '#6ED0E0',
      '#705DA0',
      '#EF843C',
      '#EAB839',
      'red',
    ];
    const { overrides, notes } = await made({
      type: 'graph',
      targets: NAMES.map((n, i) => query(n, i)),
      aliasColors: {
        ...Object.fromEntries(left.map((n, i) => [n, hues[i]])),
        'RAM Total': PALE,
        'RAM Used': '#0A50A1',
        'RAM Cache + Buffer': '#614D93',
      },
      seriesOverrides: [
        { alias: 'Apps', color: '#508642' },
        { alias: 'RAM Free', color: GREEN },
        { alias: 'SWAP Used', color: '#BF1B00' },
      ],
    });
    const got = NAMES.map((n) => tokenOf(overrides, n));
    expect(got).not.toContain(undefined);
    expect(new Set(got).size).toBe(5);
    expect(got[0]).toBe('series-3');
    for (const n of left) expect(tokenOf(overrides, n), n).toBeUndefined();
    expect(said(notes, 'coloursShared')).toBe(false);
    expect(said(notes, 'overrideDropped')).toBe(false);
  });

  it('what else such an override sets stays', async () => {
    const { overrides } = await made({
      targets: [query('a')],
      fieldConfig: {
        defaults: {},
        overrides: [colour('gone', GREEN, 'byName', { id: 'unit', value: 'bytes' })],
      },
    });
    expect(overrides).toEqual([
      { match: { by: 'name', name: 'gone' }, set: { unit: { id: 'bytes' } } },
    ]);
  });

  it('a hidden query gives no series; plain texts and the text around labels are known', async () => {
    expect(await drops('gone', [query('a')])).toBe(true);
    expect(await drops('gone', [query('a', 0, { format: undefined })])).toBe(true);
    expect(await drops('gone', [query('a'), query('gone', 1, { hide: true })])).toBe(true);
    expect(await drops('gone', [query('a'), query('{{x}}', 1, { hide: true })])).toBe(true);
    const parts = [query('a'), query('CPU {{ x }} / {{y}} busy', 1)];
    expect(await drops('gone', parts)).toBe(true);
    expect(await drops('CPU 1', parts)).toBe(true);
    expect(await drops('CPU 1 / 2 busy', parts)).toBe(false);
    // Labels without a value.
    expect(await drops('CPU / busy', parts)).toBe(false);
    // The two texts don't overlap in a name.
    expect(await drops('ab', [query('a'), query('ab{{x}}b', 1)])).toBe(true);
    expect(await drops('CPU', [query('a'), query('CPU {{x}}', 1)])).toBe(false);
  });

  it('stays where a query’s names aren’t known', async () => {
    const other: [string, object][] = [
      ['only labels', query('{{x}}', 1)],
      ['automatic', query('__auto', 1)],
      ['none', query('', 1)],
      ['a variable', query('$v', 1)],
      ['a variable in old form', query('[[v]] b', 1)],
      ['a variable among fixed text', query('b ${v}', 1)],
      ['a table', query('b', 1, { format: 'table' })],
      ['buckets', query('b', 1, { format: 'heatmap' })],
      [
        'a query that can’t run here',
        { refId: 'B', rawSql: 'select 1', datasource: { type: 'mysql' } },
      ],
      [
        'an expression',
        { refId: 'B', type: 'math', expression: '$A * 2', datasource: { type: '__expr__' } },
      ],
    ];
    for (const [what, q] of other) expect(await drops('gone', [query('a'), q]), what).toBe(false);
  });

  it('stays where something may rename series', async () => {
    const qs = [query('a')];
    const with1 = (o: object): object => ({
      fieldConfig: { defaults: {}, overrides: [colour('gone', GREEN), colour('a', 'blue')], ...o },
    });
    const rename = { id: 'displayName', value: 'gone' };
    const panels: [string, object][] = [
      ['a transformation', { transformations: [{ id: 'renameByRegex', options: {} }] }],
      ['a name for all', with1({ defaults: { displayName: 'b' } })],
      [
        'a name of one',
        with1({
          overrides: [
            colour('gone', GREEN),
            colour('a', 'blue'),
            { matcher: { id: 'byFrameRefID', options: 'A' }, properties: [rename] },
          ],
        }),
      ],
      ['rows as values', { type: 'piechart', options: { reduceOptions: { values: true } } }],
      ['chosen fields', { type: 'piechart', options: { reduceOptions: { fields: '/x/' } } }],
      ['a comparison in time', { options: { timeCompare: true } }],
    ];
    for (const [what, p] of panels) expect(await drops('gone', qs, p), what).toBe(false);
    const off = { transformations: [{ id: 'renameByRegex', disabled: true, options: {} }] };
    expect(await drops('gone', qs, off)).toBe(true);
  });

  it('stays where the name may be read in another way', async () => {
    const qs = [query('a', 0, { expr: 'rate(some_metric[5m])' })];
    for (const n of [
      'a ',
      'a 2',
      'a (old)',
      'Value',
      'Value #A',
      'Time',
      'some_metric',
      'b $v',
      'b [[v]]',
    ])
      expect(await drops(n, qs), n).toBe(false);
    expect(await drops('up{job="x"}', qs)).toBe(false);
    expect(await drops('metric', qs)).toBe(true);
    expect(await drops('A', qs)).toBe(true);
    const any = [query('a', 0, { expr: '{__name__=~"x.*"}' })];
    expect(await drops('x_total', any)).toBe(false);
    expect(await drops('x total', any)).toBe(true);
  });

  it('a pattern, a type and a query keep their colours', async () => {
    const { overrides } = await made({
      targets: [query('a')],
      fieldConfig: {
        defaults: {},
        overrides: [
          colour('gone.*', 'red', 'byRegexp'),
          colour('number', 'blue', 'byType'),
          colour('A', GREEN, 'byFrameRefID'),
        ],
      },
    });
    expect(overrides.map((o) => o.match.by)).toEqual(['regex', 'type', 'query']);
  });
});

/** `unit:import-fields` (T28 F7; T28-009, VIZ-142): a field configuration converts, or a note says what doesn't. */
import { describe, expect, it } from 'vitest';
import type { DataVisKind } from '../api/types';
import { checkBoardSpec } from '../boards/spec';
import { displayTemplate, importFieldConfig, mappingsOf } from './fieldConfig';
import { importUnit } from './units';
import { portable, whole } from './regex';

const prop = (id: string, value: unknown) => ({ id, value });
const over = (id: string, options: unknown, ...properties: { id: string; value: unknown }[]) => ({
  matcher: { id, options },
  properties,
});

function run(source: unknown, kind: DataVisKind = 'line') {
  const got = importFieldConfig(
    source,
    kind,
    (r) => (r === 'B' ? { by: 'query', ref: 'B' } : null),
    '/p',
  );
  const panel = {
    id: 'a',
    title: '',
    grid: { x: 0, y: 0, w: 1, h: 1 },
    query: { lang: 'promql', text: 'x' },
    vis: { kind, ...got.vis },
  };
  expect(checkBoardSpec({ title: 'x', panels: [panel], sections: [] })).toEqual([]);
  return { vis: got.vis, notes: got.notes.map((n) => [n.level, n.code, n.args]) };
}

describe('importFieldConfig', () => {
  it('defaults of a line', () => {
    expect(
      run({ defaults: { unit: 'bytes', decimals: 2.4, min: 0, max: 10, noValue: 'none' } }),
    ).toEqual({
      vis: {
        unit: { id: 'bytes' },
        fields: { defaults: { decimals: 2, noValue: 'none', min: 0, max: 10 } },
      },
      notes: [],
    });
    // Limits that can't both hold, and one that a logarithm can't have.
    expect(run({ defaults: { min: 5, max: 5 } }).vis.fields).toEqual({ defaults: { min: 5 } });
    expect(
      run({ defaults: { min: 0, max: 5, custom: { scaleDistribution: { type: 'log', log: 10 } } } })
        .vis.fields,
    ).toEqual({ defaults: { max: 5 } });
  });

  it('defaults of a stat: its limits are its options', () => {
    expect(run({ defaults: { min: 0, max: 10, decimals: 1 } }, 'stat').vis.fields).toEqual({
      defaults: { decimals: 1 },
    });
  });

  it('axes', () => {
    const custom = {
      axisLabel: 'x'.repeat(80),
      axisPlacement: 'right',
      axisSoftMin: -1,
      axisSoftMax: 4,
      scaleDistribution: { type: 'symlog', linearThreshold: 2 },
    };
    const { vis } = run({ defaults: { custom } });
    expect(vis.axes).toEqual({
      right: {
        scale: { kind: 'symlog', base: 10, linearThreshold: 2 },
        softMin: -1,
        softMax: 4,
        label: 'x'.repeat(64),
      },
    });
    expect(vis.fields?.overrides).toEqual([
      { match: { by: 'type', type: 'number' }, set: { axisPlacement: 'right' } },
    ]);
    expect(
      run({
        defaults: {
          custom: { scaleDistribution: { type: 'log', log: 7 }, axisCenteredZero: true },
        },
      }).notes.map((n) => n[1]),
    ).toEqual(['axisOption', 'axisOption']);
  });

  it('overrides by name, pattern, type and query', () => {
    const got = run({
      overrides: [
        over('byName', 'a', prop('unit', 's'), prop('decimals', 1), prop('min', 0), prop('max', 9)),
        over('byRegexp', '/^b|c$/', prop('noValue', '-')),
        over('byType', 'number', prop('displayName', 'x ${__field.labels.pod}')),
        over('byFrameRefID', 'B', prop('custom.axisPlacement', 'hidden')),
        over('byFrameRefID', 'Z', prop('custom.axisPlacement', 'hidden')),
      ],
    });
    expect(got.vis.fields?.overrides).toEqual([
      {
        match: { by: 'name', name: 'a' },
        set: { unit: { id: 'seconds' }, decimals: 1, min: 0, max: 9 },
      },
      { match: { by: 'regex', pattern: '.*(?:^b|c$).*' }, set: { noValue: '-' } },
      { match: { by: 'type', type: 'number' }, set: { displayName: 'x {{pod}}' } },
      { match: { by: 'query', ref: 'B' }, set: { axisPlacement: 'hidden' } },
    ]);
    expect(got.notes).toEqual([]);
  });

  it('says what is lost: a look apart from what changes what is shown', () => {
    const got = run({
      defaults: {
        color: { mode: 'continuous-GrYlRd' },
        links: [{ title: 'Runbook', url: 'javascript:alert(1)' }],
        displayName: '${__series.name}',
      },
      overrides: [
        over(
          'byName',
          'a',
          prop('color', {}),
          prop('links', []),
          prop('custom.lineWidth', 3),
          prop('custom.stacking', {}),
          prop('custom.hideFrom', { viz: true }),
        ),
        over(
          'byName',
          'b',
          prop('custom.hideFrom', { legend: true }),
          prop('thresholds', {}),
          prop('mappings', [{ type: 'value', options: { 1: { text: 'up' } } }]),
        ),
        over('byValue', { op: 'gt' }, prop('unit', 's')),
        over('byRegexp', '/(a+)+$/', prop('unit', 's')),
      ],
    });
    expect(got.vis.fields).toBeUndefined();
    expect(got.notes).toEqual([
      ['look', 'legendName', { name: '${__series.name}' }],
      ['look', 'colourByValue', { mode: 'continuous-GrYlRd' }],
      ['look', 'panelLinks', { titles: 'Runbook' }],
      ['approximated', 'overrideMatcher', { matcher: 'byValue' }],
      ['approximated', 'overrideMatcher', { matcher: 'byRegexp /(a+)+$/' }],
      [
        'look',
        'overrideDropped',
        { count: 4, what: 'color, links, custom.lineWidth, custom.hideFrom' },
      ],
      [
        'approximated',
        'overrideValues',
        { count: 4, what: 'custom.stacking, custom.hideFrom, thresholds, mappings' },
      ],
    ]);
  });

  it('on a kind without fields every member is said', () => {
    const got = run(
      {
        defaults: { decimals: 1, noValue: '-', mappings: [{ type: 'value', options: { 1: {} } }] },
        overrides: [over('byName', 'a', prop('unit', 's'), prop('color', {}))],
      },
      'heatmap',
    );
    expect(got.vis).toEqual({});
    expect(got.notes.map((n) => n[1])).toEqual([
      'decimals',
      'noValue',
      'mappings',
      'overrideDropped',
      'overrideValues',
    ]);
  });

  it('at most 32 overrides', () => {
    const got = run({
      overrides: Array.from({ length: 40 }, (_, i) =>
        over('byName', `s${String(i)}`, prop('decimals', 1)),
      ),
    });
    expect(got.vis.fields?.overrides).toHaveLength(32);
    expect(got.notes).toEqual([['approximated', 'overridesCut', { count: 8 }]]);
  });
});

it('a mapping of null is a no-value text, in every age of the format', () => {
  expect(
    mappingsOf([{ type: 'special', options: { match: 'null', result: { text: 'N/A' } } }]),
  ).toEqual({ noValue: 'N/A', others: 0 });
  expect(mappingsOf([{ id: 0, op: '=', text: 'N/A', type: 1, value: 'null' }])).toEqual({
    noValue: 'N/A',
    others: 0,
  });
  expect(
    mappingsOf([
      { type: 'value', options: { null: { text: 'none' } } },
      { type: 'range', options: {} },
      {},
    ]),
  ).toEqual({ noValue: 'none', others: 1 });
});

it('a display name with labels is a template', () => {
  expect(displayTemplate('${__field.labels.pod} / ${__field.labels["ns"]}')).toBe(
    '{{pod}} / {{ns}}',
  );
  expect(displayTemplate('${__field.name}')).toBeNull();
});

it('patterns match a whole name as the source found them inside it', () => {
  expect(['a', '^a', 'a$', '^a$', 'a\\$', 'a|b', '^(a|b)$', ''].map(whole)).toEqual([
    '.*a.*',
    'a.*',
    '.*a',
    'a',
    '.*a\\$.*',
    '.*(?:a|b).*',
    '(a|b)',
    '.*',
  ]);
  expect(portable('/^a\\/b$/')).toBe('a/b');
  for (const p of ['/a/i', '(?!a)', '\\s', '(a+)+', '[']) expect(portable(p), p).toBeNull();
});

it('units: the catalogue, a suffix, or the id with a note', () => {
  const of = (u: string): unknown => {
    const r = importUnit(u);
    return [r.unit?.suffix ?? r.unit?.id ?? null, r.note?.code ?? null];
  };
  const table: [string, string | null, string | null][] = [
    ['', null, null],
    ['short', 'count', null],
    ['none', 'none', null],
    ['bytes', 'bytes', null],
    ['decbytes', 'bytesSI', null],
    ['bits', 'bitsIEC', null],
    ['decbits', 'bits', null],
    ['bps', 'bitsPerSecond', null],
    ['Bps', 'bytesSIPerSecond', null],
    ['binBps', 'bytesPerSecond', null],
    ['binbps', 'bitsIECPerSecond', null],
    ['percent', 'percent', null],
    ['percentunit', 'percentUnit', null],
    ['reqps', 'reqPerSecond', null],
    ['ops', 'perSecond', null],
    ['µs', 'microseconds', null],
    ['dtdurations', 'seconds', null],
    ['pps', 'p/s', null],
    ['celsius', '°C', null],
    ['mbytes', 'MiB', null],
    ['suffix: cores', 'cores', null],
    ['prefix:P', 'P', 'unit'],
    ['currencyUSD', '$', 'unit'],
    ['suffix:per day', 'perday', 'unit'],
    ['madeup', 'madeup', 'unit'],
    ['a-name-that-is-far-too-long', 'a-name-that-is-f', 'unit'],
    ['dateTimeAsIso', 'none', 'unitTime'],
    ['constructor', 'constructor', 'unit'],
  ];
  for (const [id, shown, code] of table) expect(of(id), id).toEqual([shown, code]);
});

// #565 part C (board spec v39): the tile and category kinds.
describe('importFieldConfig on tiles, bars and slices', () => {
  const defaults = { unit: 'percent', decimals: 1, noValue: '-', displayName: '${__field.labels.a}' };
  const own = [
    over('byName', 'a', prop('unit', 'bytes'), prop('min', 0), prop('max', 9), prop('decimals', 2)),
  ];

  it.each(['gauge', 'bargauge'] as const)('a %s takes all of them', (kind) => {
    const got = run({ defaults: { ...defaults, min: 0, max: 5 }, overrides: own }, kind);
    expect(got.vis.fields).toEqual({
      defaults: { decimals: 1, noValue: '-' },
      overrides: [
        { match: { by: 'type', type: 'number' }, set: { displayName: '{{a}}' } },
        {
          match: { by: 'name', name: 'a' },
          set: { unit: { id: 'bytes' }, decimals: 2, min: 0, max: 9 },
        },
      ],
    });
    expect(got.notes).toEqual([]);
  });

  it.each(['barchart', 'pie'] as const)('a %s has one unit and one axis, and says so', (kind) => {
    const got = run({ defaults, overrides: own }, kind);
    expect(got.vis.fields?.overrides?.at(-1)).toEqual({
      match: { by: 'name', name: 'a' },
      set: { decimals: 2 },
    });
    expect(got.notes).toEqual([
      ['look', 'overrideDropped', { count: 2, what: 'min, max' }],
      ['approximated', 'overrideValues', { count: 1, what: 'unit' }],
    ]);
  });

  it('thresholds that judged a tile of another unit are said to be lost', () => {
    const thresholds = { mode: 'absolute', steps: [{ value: null }, { value: 80, color: 'red' }] };
    const got = (unit: string, min?: number) =>
      run(
        { defaults: { unit, thresholds, ...(min === undefined ? {} : { min }) }, overrides: own },
        'gauge',
      ).notes;
    const lost = (what: string, count: number) => [
      ['approximated', 'overrideValues', { count, what }],
    ];
    expect(got('percent')).toEqual(lost('thresholds of another unit', 1));
    expect(got('decbytes')).toEqual([]);
    expect(got('short')).toEqual([]);
    expect(got('')).toEqual([]);
  });

  it('the bars of a table’s rows are not its columns: their overrides stay out', () => {
    const got = importFieldConfig(
      { defaults: { decimals: 1, displayName: 'x' }, overrides: own },
      'barchart',
      () => null,
      '/p',
      true,
    );
    expect(got.vis.fields).toEqual({ defaults: { decimals: 1 } });
    expect(got.notes.map((n) => n.code)).toEqual([
      'legendName',
      'overrideDropped',
      'overrideValues',
    ]);
  });
});

/** Panel options (board spec v3; plan #173 Part 1 §3.6, `unit:board-options`). */
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkBoardSpec } from './spec';
import type { PanelVisKind, VisOptions } from '../api/types';
import {
  barchartOptions,
  INSTANT_KINDS,
  instantIgnored,
  keepOptions,
  optionValueValid,
  OPTION_KEYS,
  OPTION_MEMBERS,
  OPTION_NULLABLE,
  OPTION_CELL_MEMBERS,
  OPTION_KIND_TYPES,
  OPTION_OBJECT_MEMBERS,
  OPTION_ORDER,
  OPTION_TYPES,
  PENDING_KINDS,
  runsInstant,
} from './options';
import { withKind } from './kindChange';

import { mappingMembers } from './spec';

const FIXTURE = join(process.cwd(), '..', 'api', 'fixtures', 'board-spec', 'option-keys.json');
const INVALID = join(process.cwd(), '..', 'api', 'fixtures', 'board-spec', 'invalid.json');

describe('unit:board-options', () => {
  it('a kind change keeps only the keys the new kind allows', () => {
    const line = withKind(
      {
        kind: 'barchart',
        thresholds: { direction: 'above', steps: [{ value: 1, state: 'watch', label: '' }] },
        options: { reducer: 'sum', categoryBy: 'version', valueLabels: false },
      },
      'line',
    );
    expect(line).toEqual({
      kind: 'line',
      thresholds: { direction: 'above', steps: [{ value: 1, state: 'watch', label: '' }] },
    });
    expect('options' in line).toBe(false);
    expect(
      withKind({ kind: 'stat', options: { reducer: 'max', layout: 'grid' } }, 'barchart'),
    ).toEqual({
      kind: 'barchart',
      options: { reducer: 'max' },
    });
    expect(keepOptions('line', { reducer: 'max' })).toBeUndefined();
    expect(keepOptions('auto', undefined)).toBeUndefined();
  });

  it('barchart defaults', () => {
    expect(barchartOptions(undefined)).toEqual({
      reducer: 'last',
      baselineOffset: null,
      categoryBy: '',
      sort: 'valueDesc',
      orientation: 'horizontal',
      valueLabels: true,
      min: undefined,
      max: undefined,
      groupBy: null,
      groupMode: 'grouped',
    });
    expect(barchartOptions({ groupBy: 'region', groupMode: 'percent' })).toMatchObject({
      groupBy: 'region',
      groupMode: 'percent',
    });
    expect(barchartOptions({ groupBy: null, groupMode: 'stack' })).toMatchObject({
      groupBy: null,
      groupMode: 'grouped',
    });
    // The board list's sorts are not a chart's (board spec v6): the default.
    expect(barchartOptions({ sort: 'incidents' }).sort).toBe('valueDesc');
    expect(barchartOptions({ sort: 'default' }).sort).toBe('valueDesc');
    expect(barchartOptions({ sort: 'label', min: 0, baselineOffset: '7d' })).toMatchObject({
      sort: 'label',
      min: 0,
      baselineOffset: '7d',
      reducer: 'last',
    });
  });

  it('the key tables equal option-keys.json', () => {
    const f = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
      types: Record<string, string>;
      members: Record<string, string[]>;
      kinds: Record<string, string[]>;
      nullable: string[];
      objectMembers: Record<string, Record<string, [string, 'required' | 'optional']>>;
      nestedMembers: Record<string, Record<string, [string, 'required' | 'optional']>>;
      cell: Record<string, [string, 'required' | 'optional']>;
      kindTypes: Record<string, Record<string, Record<string, [string, 'required' | 'optional']>>>;
    };
    // Board spec v18 (#170): the state timeline's mappings, flattened by dots.
    expect(mappingMembers()).toEqual(f.nestedMembers['mappings']);
    // The table version (#414): a cell's members, and a table's sort as an array of keys.
    expect(OPTION_CELL_MEMBERS).toEqual(f.cell);
    expect(OPTION_KIND_TYPES).toEqual(f.kindTypes);
    expect(OPTION_ORDER).toEqual(Object.keys(f.types));
    expect(OPTION_TYPES).toEqual(f.types);
    expect(OPTION_MEMBERS).toEqual(f.members);
    expect(OPTION_KEYS).toEqual(f.kinds);
    // Board spec v7 (#234 Part 1): the geomap's nullable keys and its object members.
    expect([...OPTION_NULLABLE]).toEqual(f.nullable);
    expect(OPTION_OBJECT_MEMBERS).toEqual(f.objectMembers);
    expect(Object.keys(f.objectMembers)).toEqual([
      'location',
      'size',
      'view',
      'columns',
      'filters',
      // The tooltip version (#583, T27-016): a line's tooltip mode and sort.
      'tooltip',
    ]);
    expect(f.kinds['geomap']).toEqual([
      'reducer',
      'labels',
      'location',
      'size',
      'colour',
      'groupBy',
      'symbol',
      'cluster',
      'wheelZoom',
      'view',
    ]);
    // Every kind's keys are in OPTION_ORDER order.
    for (const [kind, keys] of Object.entries(OPTION_KEYS))
      expect(keys, kind).toEqual(OPTION_ORDER.filter((k) => keys.includes(k)));
    // The gauge and the bullet draw from #431: no kind is pending.
    expect([...PENDING_KINDS].sort()).toEqual([] satisfies PanelVisKind[]);
  });
});

describe('unit:board-options (values)', () => {
  it('a kind change keeps only valid values', () => {
    expect(
      keepOptions('barchart', { orientation: 'auto', reducer: 'max', layout: 'grid' }),
    ).toEqual({ reducer: 'max' });
    expect(keepOptions('stat', { orientation: 'vertical', min: 5, max: 500 })).toEqual({
      orientation: 'vertical',
      min: 5,
      max: 500,
    });
    expect(keepOptions('barchart', { min: 5, max: 5 })).toEqual({ min: 5 });
    expect(keepOptions('stat', { layout: 'grid', textMode: 'value' })).toEqual({ layout: 'grid' });
    expect(keepOptions('barchart', { categoryBy: 'bad key', sort: 'label' })).toEqual({
      sort: 'label',
    });
    expect(keepOptions('barchart', { orientation: 'auto' })).toBeUndefined();
  });

  // Rules that compare two keys: the per-key check cannot see them (keepOptions applies them).
  const CROSS_KEY = new Set([
    'options-min-eq-max',
    'options-stat-text-grid',
    'w-text-language-md',
    'bl-recent-query',
    'bl-starred-tag',
    // A gradient needs its fill opacity (board spec v20, #405).
    'style-gradient-alone',
    // A dash needs the dash line style (board spec v22, #406).
    'draw-dash-without-style',
    // A connect span needs connect (board spec v23, #407).
    'interp-connect-without-mode',
    // A target outside [min, max] (the gauge version, #430).
    'gauge-target-outside',
    'gauge-target-below-min',
    // A bar chart's group mode needs groupBy, and its groupBy is not its category label (v30, #434).
    'grouped-bars-mode-alone',
    'grouped-bars-mode-null-by',
    'grouped-bars-same-label',
  ]);

  it('optionValueValid is false exactly where the validator reports a value', () => {
    type Panel = { vis?: { kind?: unknown; options?: unknown } } | null;
    const cases = JSON.parse(readFileSync(INVALID, 'utf8')) as {
      name: string;
      spec: { panels?: Panel[]; sections?: { panels?: Panel[] }[] } | null;
    }[];
    const list = (x: unknown): Panel[] => (Array.isArray(x) ? (x as Panel[]) : []);
    let checked = 0;
    for (const c of cases) {
      if (CROSS_KEY.has(c.name) || c.spec === null || typeof c.spec !== 'object') continue;
      const sections = Array.isArray(c.spec.sections) ? c.spec.sections : [];
      const panels = [
        ...list(c.spec.panels).map((p, i) => ({ p, at: `/panels/${String(i)}` })),
        ...sections.flatMap((s, j) =>
          list(s.panels).map((p, i) => ({ p, at: `/sections/${String(j)}/panels/${String(i)}` })),
        ),
      ];
      const fields = checkBoardSpec(c.spec);
      for (const { p, at } of panels) {
        const o = p?.vis?.options;
        const kind = p?.vis?.kind;
        if (typeof kind !== 'string' || !(kind in OPTION_KEYS)) continue;
        if (o === null || typeof o !== 'object' || Array.isArray(o)) continue;
        for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
          const allowed: readonly string[] = OPTION_KEYS[kind as PanelVisKind];
          if (!allowed.includes(k)) continue;
          const ptr = `${at}/vis/options/${k}`;
          const reported = fields.some((f) => f.pointer === ptr || f.pointer.startsWith(`${ptr}/`));
          expect(
            optionValueValid(kind as PanelVisKind, k as keyof VisOptions, v),
            `${c.name} ${k}`,
          ).toBe(!reported);
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(20);
  });
});

// unit:instant-kinds (#551; T22-020): the kinds that take queryType, and the run predicate.
describe('unit:instant-kinds', () => {
  it('runsInstant is true for an instant panel of each instant kind only', () => {
    for (const kind of INSTANT_KINDS) {
      expect(runsInstant({ kind, options: { queryType: 'instant' } }), kind).toBe(true);
      expect(runsInstant({ kind, options: { queryType: 'range' } }), kind).toBe(false);
      expect(runsInstant({ kind }), kind).toBe(false);
    }
    expect(runsInstant({ kind: 'line', options: { queryType: 'instant' } })).toBe(false);
  });

  it('INSTANT_KINDS are the kinds whose OPTION_KEYS hold queryType', () => {
    const withKey = Object.entries(OPTION_KEYS)
      .filter(([, keys]) => keys.includes('queryType'))
      .map(([kind]) => kind);
    expect([...INSTANT_KINDS].sort()).toEqual(withKey.sort());
    expect(INSTANT_KINDS).toHaveLength(8);
  });
});

// unit:instant-ignored (#551 §4): a saved instant on a LogQL panel runs over the range.
describe('unit:instant-ignored', () => {
  it('only an instant panel of an instant kind on LogQL', () => {
    const bar = { kind: 'barchart', options: { queryType: 'instant' } } as const;
    expect(instantIgnored(bar, 'logql')).toBe(true);
    expect(instantIgnored(bar, 'promql')).toBe(false);
    expect(instantIgnored({ kind: 'barchart', options: { queryType: 'range' } }, 'logql')).toBe(
      false,
    );
    expect(instantIgnored({ kind: 'line', options: { queryType: 'instant' } }, 'logql')).toBe(
      false,
    );
  });
});

// unit:board-spec-grouped (#434; T22 §4.9.2): a kind change and keepOptions with groupBy and
// groupMode.
describe('unit:board-spec-grouped (keep)', () => {
  const grouped: VisOptions = { categoryBy: 'version', groupBy: 'region', groupMode: 'stacked' };
  it('a change to pie drops both; to a histogram keeps groupBy only', () => {
    expect(withKind({ kind: 'barchart', options: grouped }, 'pie')).toEqual({
      kind: 'pie',
      options: { categoryBy: 'version' },
    });
    expect(withKind({ kind: 'barchart', options: grouped }, 'histogram')).toEqual({
      kind: 'histogram',
      options: { groupBy: 'region' },
    });
  });

  it("a histogram's stack and '' are dropped on the change to a bar chart", () => {
    expect(
      withKind({ kind: 'histogram', options: { groupBy: '', groupMode: 'stack' } }, 'barchart'),
    ).toEqual({ kind: 'barchart' });
    expect(
      withKind(
        { kind: 'histogram', options: { groupBy: 'region', groupMode: 'overlay' } },
        'barchart',
      ),
    ).toEqual({ kind: 'barchart', options: { groupBy: 'region' } });
  });

  it('keepOptions drops a groupBy equal to the category label, then a mode without groupBy', () => {
    expect(keepOptions('barchart', grouped)).toEqual(grouped);
    expect(
      keepOptions('barchart', { categoryBy: 'version', groupBy: 'version', groupMode: 'percent' }),
    ).toEqual({ categoryBy: 'version' });
    expect(keepOptions('barchart', { groupMode: 'stacked' })).toBeUndefined();
    expect(keepOptions('barchart', { groupBy: null, groupMode: 'stacked' })).toEqual({
      groupBy: null,
    });
    expect(optionValueValid('barchart', 'groupMode', 'percent')).toBe(true);
    expect(optionValueValid('barchart', 'groupMode', 'stack')).toBe(false);
    expect(optionValueValid('histogram', 'groupMode', 'stack')).toBe(true);
    expect(optionValueValid('histogram', 'groupMode', 'stacked')).toBe(false);
    expect(optionValueValid('barchart', 'groupBy', '')).toBe(false);
    expect(optionValueValid('barchart', 'groupBy', null)).toBe(true);
  });
});

// unit:board-spec-fields (#421; T28 §6, §4.3 of the plan): a kind change keeps `vis.fields` between
// the kinds that take it, minus what the new one refuses and any override left with nothing to set;
// every other kind drops it.
describe('unit:board-spec-fields (keep)', () => {
  const fields = {
    defaults: { decimals: 2, min: 0, max: 10, noValue: 'n/a' },
    overrides: [
      { match: { by: 'name' as const, name: 'rx0' }, set: { axisPlacement: 'right' as const } },
      {
        match: { by: 'regex' as const, pattern: '^tx.*' },
        set: { unit: { id: 'bits' }, axisPlacement: 'hidden' as const },
      },
    ],
  };
  it('line to stat keeps the rest; stat to line keeps all', () => {
    expect(withKind({ kind: 'line', fields }, 'stat')).toEqual({
      kind: 'stat',
      fields: {
        defaults: { decimals: 2, noValue: 'n/a' },
        overrides: [{ match: { by: 'regex', pattern: '^tx.*' }, set: { unit: { id: 'bits' } } }],
      },
    });
    const stat = { decimals: 1 };
    expect(withKind({ kind: 'stat', fields: { defaults: stat } }, 'line')).toEqual({
      kind: 'line',
      fields: { defaults: stat },
    });
  });

  it('the tile and category kinds keep what they take (#565 part C)', () => {
    expect(withKind({ kind: 'line', fields }, 'gauge').fields).toEqual({
      defaults: { decimals: 2, noValue: 'n/a' },
      overrides: [{ match: { by: 'regex', pattern: '^tx.*' }, set: { unit: { id: 'bits' } } }],
    });
    // One axis, one unit: nothing is left of the override.
    expect(withKind({ kind: 'line', fields }, 'barchart').fields).toEqual({
      defaults: { decimals: 2, noValue: 'n/a' },
    });
  });

  it('another kind drops it', () => {
    expect(withKind({ kind: 'line', fields }, 'histogram')).toEqual({ kind: 'histogram' });
    expect(withKind({ kind: 'stat', fields }, 'bars')).toEqual({ kind: 'bars' });
  });
});

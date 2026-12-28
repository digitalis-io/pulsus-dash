/**
 * `unit:table-model`, `unit:table-cells` (#888 A3b; T22-024, T22-025, T22-017, T28-001, T28-002): the
 * columns of a table as fields. A display name changes the header and never the id; a unit, decimals
 * and a no-value text are the column's own; a date is a number that reads as a time; a rate is the
 * column's own query's.
 */
import { describe, expect, it } from 'vitest';
import type { PanelVis } from '../../api/types';
import { instant } from '../../dev/categorySynth';
import { joinRefs, pair } from '../../dev/tableSynth';
import { cellContent, displayText } from './cells';
import { columnInfos, withFormats, type ColumnSource } from './columns';
import { DEFAULT_TABLE_OPTIONS, tableModel, type RefResult, type TableModel } from './model';
import { tableRowTarget } from './rowTarget';
import { tableCsv } from './tableExport';
import { columnFilter, tableState } from './tableState';
import { tableView } from './view';

const CTX = { unit: { kind: 'none' } as const, thresholds: null, legendFormat: null };
type Fields = NonNullable<PanelVis['fields']>;
const A: ColumnSource = { ref: 'A', rateApplied: false };
const joined = (rs = joinRefs()): TableModel =>
  tableModel(rs, null, { ...DEFAULT_TABLE_OPTIONS, joinBy: ['instance'] }, CTX);
const one = (values: readonly (number | null)[]): TableModel => {
  const result = instant(
    values.map((v, i) => ({ labels: { pod: `p${String(i)}` }, value: v ?? Number.NaN })),
  );
  return tableModel([{ ref: 'A', legendFormat: null, result }], null, DEFAULT_TABLE_OPTIONS, CTX);
};
const formatted = (
  m: TableModel,
  fields: Fields | undefined,
  refs: readonly ColumnSource[] = [A],
  unit?: PanelVis['unit'],
): TableModel =>
  withFormats(
    m,
    {
      kind: 'table',
      ...(unit === undefined ? {} : { unit }),
      ...(fields === undefined ? {} : { fields }),
    },
    refs,
  );
const by = (name: string) => ({ by: 'name' as const, name });
const shown = (m: TableModel, id: string, row = 0): string => {
  const f = m.fields.find((x) => x.id === id);
  if (f === undefined) throw new Error(`no column ${id}`);
  return displayText(m, f, row, 'UTC');
};
const headers = (m: TableModel) => m.fields.map((f) => [f.id, f.header]);

describe('column formats', () => {
  const refs: ColumnSource[] = [
    { ref: 'A', rateApplied: true },
    { ref: 'B', rateApplied: false },
  ];

  it('each column its own: a rated counter beside bytes; the ids, the sort and the filters stay', () => {
    const m = formatted(
      joined(),
      {
        overrides: [
          {
            match: by('Value #B'),
            set: { displayName: 'Memory', unit: { id: 'bytes' }, decimals: 1 },
          },
        ],
      },
      refs,
    );
    expect(headers(m)).toEqual([
      ['instance', 'instance'],
      ['Value #A', 'Value #A'],
      ['Value #B', 'Memory'],
    ]);
    // A's query was rated; B's wasn't, so its bytes are no bytes per second.
    expect(shown(m, 'Value #A')).toBe('10 /s');
    expect(shown(m, 'Value #B')).toBe('0.5 B');
    const state = tableState({ sort: [{ field: 'Value #B', dir: 'asc' }] }, m.fields);
    const f = columnFilter({ field: 'Value #B', op: 'cmp', cmp: '>', value: 0.3 });
    const view = (filters: NonNullable<typeof f>[]) =>
      Array.from(
        tableView(m, { sort: state.sort, filters, issuesOnly: false, groupBy: null }).order,
      );
    expect(view([]).slice(0, 2)).toEqual([1, 0]);
    expect(f === null ? null : view([f])).toEqual([0]);
  });

  it('without the new settings nothing changes but the rate, which is each query’s own', () => {
    const m = formatted(joined(), undefined, refs, { id: 'bytes' });
    expect(headers(m).every(([id, h]) => id === h)).toBe(true);
    expect([shown(m, 'Value #A'), shown(m, 'Value #B')]).toEqual(['10 B/s', '0.5 B']);
    expect(shown(m, 'Value #B', 2)).toBe('');
    // One column for several queries keeps the rule of the panel: one rated query rates it.
    const rows = tableModel(joinRefs(), null, DEFAULT_TABLE_OPTIONS, CTX);
    expect(shown(formatted(rows, undefined, refs), 'Value')).toBe('10 /s');
  });

  it('matchers: the id or header, a pattern, the type, the query', () => {
    const set = (n: string) => ({ displayName: n });
    const m = formatted(
      joined(),
      {
        overrides: [
          { match: { by: 'type', type: 'string' }, set: set('Host') },
          { match: { by: 'regex', pattern: '^Value.*' }, set: set('Number') },
          { match: { by: 'query', ref: 'B' }, set: set('Second') },
        ],
      },
      refs,
    );
    expect(headers(m).map(([, h]) => h)).toEqual(['Host', 'Number', 'Second']);
    // A name that an override gave is never matched, and an empty one leaves the header.
    const again = formatted(joined(), {
      overrides: [
        { match: by('Value #A'), set: set('CPU') },
        { match: by('CPU'), set: set('never') },
        { match: by('Value #B'), set: set('{{gone}}') },
      ],
    });
    expect(headers(again).map(([, h]) => h)).toEqual(['instance', 'CPU', 'Value #B']);
  });

  it('over time: a series by its name or its label text, and its labels in the new name', () => {
    const rs: RefResult[] = [{ ref: 'A', legendFormat: '{{instance}}', result: pair() }];
    const m = tableModel(rs, null, { ...DEFAULT_TABLE_OPTIONS, rows: 'time' }, CTX);
    const f = formatted(m, {
      overrides: [
        { match: by('i-1'), set: { displayName: 'host {{instance}}', unit: { id: 'percent' } } },
        { match: by('up{instance="i-2"}'), set: { displayName: 'second' } },
        { match: { by: 'type', type: 'time' }, set: { displayName: 'When' } },
      ],
    });
    expect(headers(f)).toEqual([
      ['Time', 'When'],
      ['i-1', 'host i-1'],
      ['i-2', 'second'],
    ]);
    expect(shown(f, 'i-1')).toBe('1 %');
  });

  it('a name that is a column’s id selects that column alone, not a series labelled alike', () => {
    const rs: RefResult[] = [
      { ref: 'A', legendFormat: null, result: pair() },
      { ref: 'B', legendFormat: 'b {{instance}}', result: pair() },
    ];
    const m = tableModel(rs, null, { ...DEFAULT_TABLE_OPTIONS, rows: 'time' }, CTX);
    const f = formatted(
      m,
      { overrides: [{ match: by('up{instance="i-1"}'), set: { displayName: 'CPU' } }] },
      refs,
    );
    expect(headers(f).filter(([, h]) => h === 'CPU')).toEqual([['up{instance="i-1"}', 'CPU']]);
  });

  it('the fields the editor counts are the built-in ones', () => {
    const m = formatted(joined(), {
      overrides: [{ match: by('Value #A'), set: { displayName: 'CPU' } }],
    });
    expect(columnInfos(m, refs).map((i) => [i.shownName, i.type, i.source.ref])).toEqual([
      ['instance', 'string', null],
      ['Value #A', 'number', 'A'],
      ['Value #B', 'number', 'B'],
    ]);
  });
});

describe('dates', () => {
  const date = (id: 'dateTime' | 'dateTimeSeconds'): Fields => ({
    overrides: [{ match: by('Value'), set: { unit: { id }, displayName: 'Seen' } }],
  });

  it('a number of milliseconds or of seconds reads as a time in the zone; CSV has the number', () => {
    const ms = formatted(one([1766836800000]), date('dateTime'));
    const s = formatted(one([1766836800]), date('dateTimeSeconds'), [
      { ref: 'A', rateApplied: true },
    ]);
    expect([shown(ms, 'Value'), shown(s, 'Value')]).toEqual([
      '2025-12-27 12:00:00',
      '2025-12-27 12:00:00',
    ]);
    const f = ms.fields.find((x) => x.id === 'Value');
    if (f === undefined) throw new Error('no Value');
    expect(displayText(ms, f, 0, 'Asia/Tokyo')).toBe('2025-12-27 21:00:00');
    expect(tableCsv(ms, ms.fields, [0], 'UTC')).toBe('pod,Seen\r\np0,1766836800000\r\n');
  });

  it('a number that is no date in a calendar stays a number', () => {
    const m = formatted(one([9e15, -1e14]), date('dateTime'));
    expect([0, 1].map((r) => shown(m, 'Value', r))).toEqual([
      '9000000000000000',
      '-100000000000000',
    ]);
  });

  it('a later unit takes the date away', () => {
    const m = formatted(one([1766836800]), {
      overrides: [
        ...(date('dateTimeSeconds').overrides ?? []),
        { match: { by: 'type', type: 'number' }, set: { unit: { id: 'none' } } },
      ],
    });
    expect(shown(m, 'Value')).toBe('1766836800');
  });
});

describe('no value', () => {
  it('shows in empty cells of every column; the raw cell and a link stay empty', () => {
    const base = joined([
      ...joinRefs().slice(0, 1),
      {
        ref: 'B',
        legendFormat: null,
        result: instant([{ labels: { mode: 'x' }, value: 1 }]),
      },
    ]);
    const m = formatted(base, { defaults: { noValue: 'none' } });
    const last = base.n - 1;
    expect([shown(m, 'instance', last), shown(m, 'Value #A', last)]).toEqual(['none', 'none']);
    expect(tableCsv(m, m.fields, [last], 'UTC')).toBe('instance,Value #A,Value #B\r\n,,1\r\n');
    const f = m.fields[0];
    if (f === undefined) throw new Error('no column');
    const link = cellContent(m, f, last, { type: 'link', url: '/x?h=${__value}' }, 'auto', {
      timeZone: 'UTC',
      window: null,
    });
    expect(link).toMatchObject({ kind: 'link', text: 'none', href: null });
  });

  it('decimals and a no-value text for all, and other ones for one column', () => {
    const m = formatted(joined(), {
      defaults: { decimals: 2, noValue: '-' },
      overrides: [{ match: by('Value #B'), set: { decimals: 0, noValue: 'n/a' } }],
    });
    expect([shown(m, 'Value #A'), shown(m, 'Value #B', 2)]).toEqual(['10.00', 'n/a']);
  });
});

it('the Inspector names the values as the header does, and keeps the labels their own names', () => {
  const m = formatted(joined(), {
    defaults: { noValue: 'none' },
    overrides: [
      { match: by('instance'), set: { displayName: 'Host' } },
      { match: by('Value #A'), set: { displayName: 'CPU', unit: { id: 'percent' } } },
    ],
  });
  const r = tableRowTarget(m, 0, { panelId: null, title: 'T', stepMs: null, timeZone: 'UTC' });
  // Pivots and board filters go by the label.
  expect(r.labels).toEqual({ instance: 'i-1' });
  expect(r.fields.map((f) => [f.id, f.header, f.text])).toEqual([
    ['instance', 'Host', 'i-1'],
    ['Value #A', 'CPU', '10 %'],
    ['Value #B', 'Value #B', '0.5'],
  ]);
});

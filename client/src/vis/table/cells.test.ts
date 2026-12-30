/**
 * `unit:table-cells` (VIZ-141, T22-025, T28-005; #423): the value mappings of a table's columns. A number and a text
 * show their mapping's text; a mapped state or colour shows in an `auto` cell too; what sorts, filters, links and
 * exports stays raw.
 */
import { describe, expect, it } from 'vitest';
import type { PanelVis } from '../../api/types';
import { instant } from '../../dev/categorySynth';
import type { FieldMapping } from '../../engine/api';
import type { Thresholds } from '../thresholds';
import { cellContent, cellNote, displayText, rowTint, type CellOption } from './cells';
import { withFormats } from './columns';
import {
  DEFAULT_TABLE_OPTIONS,
  rowWorst,
  tableModel,
  type TableField,
  type TableModel,
} from './model';
import { tableCsv } from './tableExport';
import { tableView } from './view';
import { NO_QUERY } from './viewCore';

const FAILING: Thresholds = {
  direction: 'above',
  steps: [{ value: 80, state: 'failing', label: '' }],
};
const base = (values: readonly number[], thresholds: Thresholds | null = null): TableModel =>
  tableModel(
    [
      {
        ref: 'A',
        legendFormat: null,
        result: instant(
          values.map((value, i) => ({ labels: { code: ['200', '503', ''][i % 3] ?? '' }, value })),
        ),
      },
    ],
    null,
    DEFAULT_TABLE_OPTIONS,
    { unit: { kind: 'none' }, thresholds, legendFormat: null },
  );
const mapped = (m: TableModel, on: Record<string, readonly FieldMapping[]>): TableModel => {
  const vis: PanelVis = {
    kind: 'table',
    fields: {
      overrides: Object.entries(on).map(([name, mappings]) => ({
        match: { by: 'name', name },
        set: { mappings: [...mappings] },
      })),
    },
  };
  return withFormats(m, vis, [{ ref: 'A', rateApplied: false }]);
};
const value = (v: number, rest: Omit<FieldMapping, 'match'>): FieldMapping => ({
  match: { kind: 'value', value: v },
  ...rest,
});
const state = (s: 'ok' | 'failing' | 'unknown') => ({ role: 'state', state: s }) as const;
const columnOf = (m: TableModel, id: string): TableField => {
  const f = m.fields.find((x) => x.id === id);
  if (f === undefined) throw new Error(`no column ${id}`);
  return f;
};
const cell = (m: TableModel, id: string, row: number, option: CellOption | null = null) => {
  return cellContent(m, columnOf(m, id), row, option, 'auto', { timeZone: 'UTC', window: null });
};
const UP_DOWN = [
  value(1, { text: 'UP', colour: state('ok') }),
  value(0, { text: 'DOWN', colour: state('failing') }),
];

describe('table cells with value mappings', () => {
  it('an auto cell with a mapped state is coloured text with its glyph; without a mapping it is plain', () => {
    const m = mapped(base([0, 1, 0.5]), { Value: UP_DOWN });
    expect(cell(m, 'Value', 0)).toMatchObject({ kind: 'text', text: 'DOWN', state: 'failing' });
    expect(cell(m, 'Value', 1)).toMatchObject({ kind: 'text', text: 'UP', state: 'ok' });
    expect(cell(m, 'Value', 2)).toMatchObject({ kind: 'text', text: '0.5', state: null });
  });

  it('a text alone leaves an auto cell plain, and the state by thresholds where a cell shows one', () => {
    const m = mapped(base([90, 10], FAILING), { Value: [value(90, { text: 'DOWN' })] });
    expect(cell(m, 'Value', 0)).toMatchObject({ text: 'DOWN', state: null });
    expect(cell(m, 'Value', 0, { type: 'colorText' })).toMatchObject({
      text: 'DOWN',
      state: 'failing',
    });
  });

  it('a series colour: the text in it, but no state that is not OK is hidden', () => {
    const blue = { role: 'series', index: 0 } as const;
    const m = mapped(base([90, 10], FAILING), {
      Value: [value(90, { colour: blue }), value(10, { colour: blue })],
    });
    expect(cell(m, 'Value', 0)).toMatchObject({ state: null, colourIndex: null });
    expect(cell(m, 'Value', 0, { type: 'state' })).toMatchObject({ state: 'failing' });
    expect(cell(m, 'Value', 1)).toMatchObject({ text: '10', state: null, colourIndex: 0 });
    expect(cell(m, 'Value', 1, { type: 'colorBackground' })).toMatchObject({
      tint: null,
      colourIndex: 0,
    });
  });

  it('a column of texts: by value, by text, by pattern and the empty cell', () => {
    const m = mapped(base([1, 2, 3]), {
      code: [
        value(200, { text: 'OK' }),
        { match: { kind: 'regex', pattern: '5\\d\\d' }, text: 'Error', colour: state('failing') },
        { match: { kind: 'text', text: '' }, text: 'none' },
      ],
    });
    expect([0, 1, 2].map((r) => cell(m, 'code', r))).toMatchObject([
      { text: 'OK', state: null },
      { text: 'Error', state: 'failing' },
      { text: 'none', state: null },
    ]);
  });

  it('no value is healthy: an infinite one, a missing one and a time have no mapping', () => {
    const open: FieldMapping = {
      match: { kind: 'range', gte: 1 },
      text: 'fine',
      colour: state('ok'),
    };
    const m = mapped(base([Infinity, NaN, 1]), { Value: [open] });
    expect([0, 1, 2].map((r) => cell(m, 'Value', r))).toMatchObject([
      // A reducer takes no infinite sample: the cell is empty.
      { text: '', state: null },
      { text: '', state: null },
      { text: 'fine', state: 'ok' },
    ]);
    const overTime: TableModel = {
      ...base([5]),
      fields: [
        {
          id: 'Value',
          name: 'Time',
          header: 'Time',
          type: 'time',
          unit: null,
          ref: null,
          reducer: null,
        },
      ],
    };
    const t = withFormats(overTime, { kind: 'table', fields: { defaults: { mappings: [open] } } }, [
      { ref: 'A', rateApplied: false },
    ]);
    expect(displayText(t, columnOf(t, 'Value'), 0, 'UTC')).toBe('1970-01-01 00:00:00');
  });

  it('a mapped row colour, issues only and the worst state go by the mapped states', () => {
    const plain = base([0, 1, 2]);
    const m = mapped(plain, { Value: UP_DOWN });
    const field = columnOf(m, 'Value');
    const row = { type: 'colorBackground', row: true } as const;
    expect(rowTint(m, [{ field, cell: row }], 0)).toMatchObject({ state: 'failing' });
    expect(rowTint(m, [{ field, cell: row }], 2)).toBeNull();
    expect(Array.from(tableView(m, { ...NO_QUERY, issuesOnly: true }).order)).toEqual([0]);
    expect(m.coverage.worstState).toBe('failing');
    expect(plain.states.size).toBe(0);
  });

  it('the CSV, the raw value of a link and the filters have the number', () => {
    const m = mapped(base([0, 1, 2]), { Value: UP_DOWN });
    const csv = tableCsv(m, m.fields, tableView(m, NO_QUERY).order, 'UTC');
    expect(csv).not.toContain('DOWN');
    expect(cell(m, 'Value', 0, { type: 'link', url: '/x?v=${__value.raw}&t=${__value}' })).toEqual({
      kind: 'link',
      text: 'DOWN',
      href: '/x?v=0&t=DOWN',
      align: 'right',
    });
  });

  it('a row without the label is matched by no pattern: its no-value text, and no state', () => {
    const rest: FieldMapping = {
      match: { kind: 'regex', pattern: '.*' },
      text: 'Fine',
      colour: state('ok'),
    };
    const vis: PanelVis = {
      kind: 'table',
      fields: { defaults: { noValue: 'n/a', mappings: [rest] } },
    };
    const m = withFormats(base([1, 2, 3]), vis, [{ ref: 'A', rateApplied: false }]);
    expect([0, 1, 2].map((r) => cell(m, 'code', r))).toMatchObject([
      { text: 'Fine', state: 'ok' },
      { text: 'Fine', state: 'ok' },
      { text: 'n/a', state: null },
    ]);
    expect(rowWorst(m, 2)).toBeNull();
  });

  it('mappings of numbers for all columns leave the labels alone, those of texts do not', () => {
    const vis = (more: object = {}): PanelVis => ({
      kind: 'table',
      fields: {
        defaults: {
          mappings: [
            value(200, { text: 'DOWN', colour: state('failing') }),
            { match: { kind: 'text', text: '503' }, text: 'Busy' },
          ],
        },
        ...more,
      },
    });
    const of = (v: PanelVis) => withFormats(base([200, 1]), v, [{ ref: 'A', rateApplied: false }]);
    const m = of(vis());
    expect(cell(m, 'Value', 0)).toMatchObject({ text: 'DOWN', state: 'failing' });
    expect(cell(m, 'code', 0)).toMatchObject({ text: '200', state: null });
    expect(cell(m, 'code', 1)).toMatchObject({ text: 'Busy' });
    const own = of(
      vis({
        overrides: [
          {
            match: { by: 'name', name: 'code' },
            set: { mappings: [value(200, { text: 'Success' })] },
          },
        ],
      }),
    );
    expect(cell(own, 'code', 0)).toMatchObject({ text: 'Success' });
  });

  it('a State cell with a colour in place of its state shows the text with its swatch', () => {
    const m = mapped(base([90, 10], FAILING), {
      Value: [value(10, { text: 'idle', colour: { role: 'series', index: 0 } })],
    });
    expect(cell(m, 'Value', 0, { type: 'state' })).toMatchObject({
      kind: 'state',
      state: 'failing',
    });
    expect(cell(m, 'Value', 1, { type: 'state' })).toMatchObject({
      kind: 'text',
      text: 'idle',
      state: null,
      colourIndex: 0,
      align: 'left',
    });
  });

  it('"Needs thresholds" goes when a mapping gives what the cell shows', () => {
    const blue = value(1, { colour: { role: 'series', index: 0 } });
    expect(cellNote('colorText', false)).toBe('Needs thresholds');
    expect(cellNote('colorText', true)).toBeNull();
    expect(cellNote('colorText', false, [blue])).toBeNull();
    expect(cellNote('state', false, [blue])).toBe('Needs thresholds');
    expect(cellNote('state', false, UP_DOWN)).toBeNull();
    expect(cellNote('state', false, [value(1, { text: 'UP' })])).toBe('Needs thresholds');
  });
});

// #422, T28-003: thresholds of a column's own.
describe('unit:table-own-thresholds', () => {
  const own = (m: TableModel, set: object, more: object = {}): TableModel =>
    withFormats(
      m,
      {
        kind: 'table',
        fields: { overrides: [{ match: { by: 'name', name: 'Value' }, set: { ...set } }], ...more },
      },
      [{ ref: 'A', rateApplied: false }],
    );
  const at = (value: number): { thresholds: Thresholds } => ({
    thresholds: { direction: 'above', steps: [{ value, state: 'failing', label: '' }] },
  });
  const stateOf = (m: TableModel) =>
    [0, 1, 2].map((r) => {
      const c = cellContent(m, columnOf(m, 'Value'), r, { type: 'state' }, 'auto', {
        timeZone: 'UTC',
        window: null,
      });
      return c.kind === 'state' ? c.state : c.kind;
    });

  it('judge it in place of the panel’s, and without them', () => {
    expect(stateOf(own(base([5, 50, NaN], FAILING), at(10)))).toEqual(['ok', 'failing', 'unknown']);
    const m = own(base([5, 50, NaN]), at(10));
    expect(stateOf(m)).toEqual(['ok', 'failing', 'unknown']);
    expect([m.coverage.worstState, rowWorst(m, 1)]).toEqual(['failing', 'failing']);
    expect(columnOf(m, 'Value').judged).toBe(true);
    // Another set of them over the same rows is another model, and the same one is not.
    const rows = base([5, 50, NaN]);
    expect(own(rows, at(60)).states).not.toBe(own(rows, at(10)).states);
    expect(own(rows, at(10)).states).toBe(own(rows, at(10)).states);
    expect(stateOf(own(rows, at(60)))).toEqual(['ok', 'ok', 'unknown']);
  });

  it('a mapping without a colour leaves their state, a colour hides none that isn’t OK', () => {
    const mappings = [
      value(50, { text: 'full' }),
      value(60, { text: 'sixty', colour: { role: 'series', index: 0 } }),
    ];
    const m = own(base([50, 60, 5]), at(10), { defaults: { mappings } });
    expect(stateOf(m)).toEqual(['failing', 'failing', 'ok']);
  });

  it('are of numbers: a label’s column has no state by them', () => {
    const m = withFormats(
      base([50]),
      {
        kind: 'table',
        fields: { overrides: [{ match: { by: 'regex', pattern: '.*' }, set: at(10) }] },
      },
      [{ ref: 'A', rateApplied: false }],
    );
    expect([...m.states.keys()]).toEqual(['Value']);
  });
});

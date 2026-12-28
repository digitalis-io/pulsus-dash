import { describe, expect, it } from 'vitest';
import type { TableField } from './model';
import {
  cycleSort,
  moveColumn,
  setFilter,
  setHidden,
  setWidth,
  tableState,
  visibleColumns,
  writeOptions,
} from './tableState';

const f = (id: string): TableField => ({
  id,
  name: id,
  header: id,
  type: 'string',
  unit: null,
  ref: null,
  reducer: null,
});
const FIELDS = ['instance', 'job', 'Value'].map(f);

describe('unit:table-keys (state)', () => {
  it('the stored options give the state: listed columns first, the rest in model order', () => {
    const s = tableState(
      {
        columns: [
          { field: 'Value', width: 120 },
          { field: 'gone', hidden: true },
          { field: 'job', hidden: true },
        ],
        sort: [{ field: 'Value', dir: 'desc' }],
        frozen: 1,
      },
      FIELDS,
    );
    expect(s.columns.map((c) => [c.field, c.width, c.hidden, c.present])).toEqual([
      ['Value', 120, false, true],
      ['gone', null, true, false],
      ['job', null, true, true],
      ['instance', null, false, true],
    ]);
    expect(visibleColumns(s).map((c) => c.field)).toEqual(['Value', 'instance']);
    expect(s.sort).toEqual([{ field: 'Value', dir: 'desc' }]);
    expect(s.frozen).toBe(1);
    expect(s.issuesOnly).toBe(false);
  });

  it('a header click cycles asc → desc → none; Shift adds or cycles a secondary key, at most 3', () => {
    expect(cycleSort([], 'job', false)).toEqual([{ field: 'job', dir: 'asc' }]);
    expect(cycleSort([{ field: 'job', dir: 'asc' }], 'job', false)).toEqual([
      { field: 'job', dir: 'desc' },
    ]);
    expect(cycleSort([{ field: 'job', dir: 'desc' }], 'job', false)).toEqual([]);
    expect(cycleSort([{ field: 'job', dir: 'asc' }], 'Value', false)).toEqual([
      { field: 'Value', dir: 'asc' },
    ]);
    const two = cycleSort([{ field: 'job', dir: 'asc' }], 'Value', true);
    expect(two).toEqual([
      { field: 'job', dir: 'asc' },
      { field: 'Value', dir: 'asc' },
    ]);
    expect(cycleSort(two, 'Value', true)).toEqual([
      { field: 'job', dir: 'asc' },
      { field: 'Value', dir: 'desc' },
    ]);
    const three = cycleSort(two, 'instance', true);
    expect(cycleSort(three, 'x', true)).toEqual(three);
  });

  it('move, resize, hide and filter; the options written back keep the other keys', () => {
    let s = tableState(undefined, FIELDS);
    s = moveColumn(s, 'job', 1);
    expect(visibleColumns(s).map((c) => c.field)).toEqual(['instance', 'Value', 'job']);
    expect(moveColumn(s, 'job', 1)).toBe(s);
    s = setWidth(s, 'instance', 30);
    expect(s.columns[0]?.width).toBe(48);
    s = setWidth(s, 'instance', 900);
    expect(s.columns[0]?.width).toBe(800);
    s = setHidden(s, 'Value', true);
    s = setFilter(s, 'job', { field: 'job', op: 'contains', text: 'api' });
    s = setFilter(s, 'job', { field: 'job', op: 'regex', pattern: '^a' });
    expect(s.filters).toEqual([{ field: 'job', op: 'regex', pattern: '^a' }]);
    const o = writeOptions(
      { rows: 'series', labels: 'columns' },
      { ...s, sort: [{ field: 'job', dir: 'asc' }] },
    );
    expect(o).toEqual({
      rows: 'series',
      labels: 'columns',
      sort: [{ field: 'job', dir: 'asc' }],
      filters: [{ field: 'job', op: 'regex', pattern: '^a' }],
      columns: [
        { field: 'instance', width: 800 },
        { field: 'Value', hidden: true },
        { field: 'job' },
      ],
    });
    expect(setFilter(s, 'job', null).filters).toEqual([]);
    // The defaults write nothing.
    expect(writeOptions(undefined, tableState(undefined, FIELDS))).toBeUndefined();
  });
});

it('what no board can store is left out: ids over 256 characters, and plain columns past the 256th', () => {
  const f = (id: string) => ({
    id,
    name: id,
    header: id,
    type: 'number' as const,
    unit: null,
    ref: null,
    reducer: null,
  });
  const many = [f('x'.repeat(257)), ...Array.from({ length: 300 }, (_, i) => f(`c${String(i)}`))];
  const s = setHidden(tableState(undefined, many), 'c2', true);
  const columns = writeOptions(undefined, s)?.columns ?? [];
  expect(columns).toHaveLength(256);
  expect(columns.some((c) => c.field.length > 256)).toBe(false);
  expect(columns[2]).toEqual({ field: 'c2', hidden: true });
});

/**
 * unit:field-values (#423; T28 §4.2): the values that the editor's preview has now, most frequent first, as they
 * are and never as they read: 0.99999 is no 1. More than 12 different ones are no list to choose from.
 */
import { describe, expect, it } from 'vitest';
import type { TableField } from '../vis/table/model';
import { valuesNow, valuesOfTable, valuesOfView, type FieldValues } from './fieldValues';
import type { PanelView } from './panelRun';

const numbers = (o: Record<string, number[]>): FieldValues => ({
  counted: true,
  numbers: new Map(Object.entries(o)),
  texts: new Map(),
});

describe('unit:field-values', () => {
  it('most frequent first, then the smaller; nothing that is no value', () => {
    const v = numbers({ a: [1], b: [0], c: [1], d: [NaN], e: [Infinity], f: [0.99999], g: [2e15] });
    expect(valuesNow(v, null)).toEqual([
      { value: 1, n: 2 },
      { value: 0, n: 1 },
      { value: 0.99999, n: 1 },
    ]);
    expect(valuesNow(v, new Set(['b']))).toEqual([{ value: 0, n: 1 }]);
    expect(valuesNow(null, null)).toEqual([]);
  });

  it('at most 6, and none of more than 12', () => {
    const upTo = (n: number) => numbers({ a: Array.from({ length: n }, (_, i) => i) });
    expect(valuesNow(upTo(12), null)).toHaveLength(6);
    expect(valuesNow(upTo(13), null)).toEqual([]);
  });

  it('a table: its numbers for all columns, a label’s texts for that column', () => {
    const field = (id: string, type: 'number' | 'string' | 'time') => ({ id, type }) as TableField;
    const v = valuesOfTable({
      fields: [field('code', 'string'), field('Last', 'number'), field('Time', 'time')],
      num: new Map([
        ['Last', Float64Array.of(1, 1, 0)],
        ['Time', Float64Array.of(1, 2, 3)],
      ]),
      str: new Map([['code', Uint32Array.of(1, 2, 1)]]),
      dict: ['', '200', '500'],
    });
    expect(valuesNow(v, new Set(['code']))).toEqual([
      { value: '200', n: 2 },
      { value: '500', n: 1 },
    ]);
    // For all columns, the names in the labels are no values.
    expect(valuesNow(v, null)).toEqual([
      { value: 1, n: 2 },
      { value: 0, n: 1 },
    ]);
  });

  it('a line: every sample shown, without a count that says nothing', () => {
    const v = valuesOfView({
      kind: 'frame',
      vis: 'line',
      result: {
        kind: 'series',
        series: [
          { key: '1', values: Float64Array.of(1, 1, NaN, 0) },
          { key: '2', values: Float64Array.of(0, 0, 0) },
        ],
      },
    } as unknown as PanelView);
    expect(v?.counted).toBe(false);
    expect(valuesNow(v, null).map((x) => x.value)).toEqual([0, 1]);
    expect(valuesOfView({ kind: 'loading' } as unknown as PanelView)).toBeNull();
  });
});

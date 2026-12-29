/**
 * The values that the panel editor's preview has now, by field (#423; VIZ-144, T28 §4.2): what the mappings editor
 * offers to choose from. They are the numbers themselves, after the panel's reducer and rate, as a mapping compares
 * them, never their rounded texts. Pure.
 */
import { SCALAR_KEY } from '../vis/framePlan';
import type { TableModel } from '../vis/table/model';
import { FIELD_LIMIT } from './fields';
import type { PanelView } from './panelRun';

export interface FieldValues {
  /** Whether how often a value is there says something: not on a line, whose samples it would count. */
  readonly counted: boolean;
  /** Numbers by field key. */
  readonly numbers: ReadonlyMap<string, ArrayLike<number>>;
  /** The texts of a table's label columns, by column id. */
  readonly texts: ReadonlyMap<
    string,
    { readonly codes: Uint32Array; readonly dict: readonly string[] }
  >;
}

/** One value and how often it is there. */
export interface ValueNow {
  readonly value: number | string;
  readonly n: number;
}

/** With more different values than this a list is no help, and this many of them are shown. */
const MAX_DISTINCT = 12;
const MAX_SHOWN = 6;

const ofMarks = (
  marks: readonly { readonly key: string; readonly value: number }[],
): FieldValues => ({
  counted: true,
  numbers: new Map(marks.map((m) => [m.key, [m.value]])),
  texts: new Map(),
});

/** The values of the tiles, bars, slices or lines of `v`; null for a view without. */
export function valuesOfView(v: PanelView): FieldValues | null {
  if (v.kind === 'category' || v.kind === 'pie' || v.kind === 'bargauge')
    return ofMarks(v.model.all);
  if (v.kind !== 'frame') return null;
  if (v.stat !== undefined) return ofMarks(v.stat.all);
  if (v.vis !== 'line') return null;
  const r = v.result;
  const numbers =
    r.kind === 'series'
      ? r.series.map((s): [string, ArrayLike<number>] => [s.key, s.values])
      : r.kind === 'scalar'
        ? [[SCALAR_KEY, [r.scalar.value]] as [string, ArrayLike<number>]]
        : [];
  return { counted: false, numbers: new Map(numbers), texts: new Map() };
}

/** The cells of a table by column; a time is no value to map. */
export function valuesOfTable(m: Pick<TableModel, 'fields' | 'num' | 'str' | 'dict'>): FieldValues {
  const numbers = new Map<string, ArrayLike<number>>();
  for (const f of m.fields) {
    const values = f.type === 'number' ? m.num.get(f.id) : undefined;
    if (values !== undefined) numbers.set(f.id, values);
  }
  const texts = new Map([...m.str].map(([id, codes]) => [id, { codes, dict: m.dict }]));
  return { counted: true, numbers, texts };
}

/**
 * The most frequent values of the fields `keys`, or of every field of numbers (null): none when there are more than
 * 12 different ones. A run of equal samples is counted at once, and a 13th value ends the count.
 */
export function valuesNow(
  v: FieldValues | null,
  keys: ReadonlySet<string> | null,
): readonly ValueNow[] {
  if (v === null) return [];
  const count = new Map<number | string, number>();
  const add = (x: number | string, n: number): boolean => {
    count.set(x, (count.get(x) ?? 0) + n);
    return count.size <= MAX_DISTINCT;
  };
  for (const [key, values] of v.numbers) {
    if (keys?.has(key) === false) continue;
    for (let i = 0; i < values.length;) {
      const x = values[i] ?? NaN;
      let j = i + 1;
      while (j < values.length && values[j] === x) j++;
      if (Math.abs(x) <= FIELD_LIMIT && !add(x + 0, j - i)) return [];
      i = j;
    }
  }
  if (keys !== null)
    for (const [key, { codes, dict }] of v.texts) {
      if (!keys.has(key)) continue;
      const by = new Map<number, number>();
      for (const c of codes) by.set(c, (by.get(c) ?? 0) + 1);
      if (by.size > MAX_DISTINCT) return [];
      for (const [c, n] of by) if (!add(dict[c] ?? '', n)) return [];
    }
  return [...count]
    .map(([value, n]) => ({ value, n }))
    .sort((a, b) => b.n - a.n || (a.value < b.value ? -1 : 1))
    .slice(0, MAX_SHOWN);
}

/**
 * A table panel's interaction state (T22-026; #414): the sort, the filters, the columns in shown
 * order with their widths, visibility, cells and alignment, the frozen count and Show issues only.
 * It starts from the stored `vis.options` (the table version, T22 §4.7.8) and the model's fields;
 * `writeOptions` writes it back, so an edit in Edit mode is saved with the board. Pure.
 */
import type { VisOptions } from '../../api/types';
import { TABLE_LIMITS } from '../../boards/options';
import type { CellOption } from './cells';
import type { TableField, TableOptions } from './model';
import type { ColumnFilter, SortKey, TableQuery } from './view';

export type ColumnAlign = 'auto' | 'left' | 'right' | 'center';
type ColumnOption = NonNullable<VisOptions['columns']>[number];

export interface ColumnState {
  readonly field: string;
  readonly width: number | null;
  readonly hidden: boolean;
  readonly cell: CellOption | null;
  readonly align: ColumnAlign;
  /** The stored entry's other members (wrap, footer: #418), kept as they are. */
  readonly rest: Omit<ColumnOption, 'field' | 'width' | 'hidden' | 'cell' | 'align'>;
  /** The model has the field; a stored entry for an absent field is kept, not shown. */
  readonly present: boolean;
}

export interface TableState {
  readonly sort: readonly SortKey[];
  readonly filters: readonly ColumnFilter[];
  /** Every column, in shown order. */
  readonly columns: readonly ColumnState[];
  readonly frozen: number;
  /** A session filter (T22-023): not stored. */
  readonly issuesOnly: boolean;
  /** The order is the stored one or a move's, not the model's: `columns` is written. */
  readonly ordered: boolean;
}

const entry = (c: ColumnOption, present: boolean): ColumnState => {
  const { field, width, hidden, cell, align, ...rest } = c;
  return {
    field,
    width: width ?? null,
    hidden: hidden ?? false,
    cell: cell ?? null,
    align: align ?? 'auto',
    rest,
    present,
  };
};

/** The state of the stored `o` over `fields`: listed columns first, then the rest in model order. */
export function tableState(o: VisOptions | undefined, fields: readonly TableField[]): TableState {
  const ids = new Set(fields.map((f) => f.id));
  const listed = (o?.columns ?? []).map((c) => entry(c, ids.has(c.field)));
  const seen = new Set(listed.map((c) => c.field));
  const rest = fields.filter((f) => !seen.has(f.id)).map((f) => entry({ field: f.id }, true));
  const sort = Array.isArray(o?.sort) ? o.sort : [];
  return {
    sort,
    filters: (o?.filters ?? []).flatMap((f) => {
      const c = columnFilter(f);
      return c === null ? [] : [c];
    }),
    columns: [...listed, ...rest],
    frozen: o?.frozen ?? 0,
    issuesOnly: false,
    ordered: o?.columns !== undefined,
  };
}

type FilterOption = NonNullable<VisOptions['filters']>[number];

/** A stored filter as the view's `ColumnFilter`; null when its operands are missing. */
export function columnFilter(f: FilterOption): ColumnFilter | null {
  const field = f.field;
  switch (f.op) {
    case 'contains':
      return f.text === undefined ? null : { field, op: 'contains', text: f.text };
    case 'regex':
      return f.pattern === undefined ? null : { field, op: 'regex', pattern: f.pattern };
    case 'cmp':
      return f.cmp === undefined || f.value === undefined
        ? null
        : { field, op: 'cmp', cmp: f.cmp, value: f.value };
    case 'between':
      return f.from === undefined || f.to === undefined
        ? null
        : { field, op: 'between', from: f.from, to: f.to };
    case 'expr':
      return f.expr === undefined ? null : { field, op: 'expr', expr: f.expr };
  }
}

/** The model options of the stored `o` (T22 §4.7.2 `TableOptions`, with its defaults). */
export function modelOptions(o: VisOptions | undefined): TableOptions {
  return {
    rows: o?.rows ?? 'series',
    reducers: o?.reducers ?? ['last'],
    labels: o?.labels === 'name' ? 'name' : 'columns',
    joinBy: o?.joinBy ?? [],
  };
}

/** The view query of `s`. */
export function queryOf(s: TableState, groupBy: string | null = null): TableQuery {
  return { sort: s.sort, filters: s.filters, issuesOnly: s.issuesOnly, groupBy };
}

/** The shown columns: present and not hidden, in order. */
export function visibleColumns(s: TableState): ColumnState[] {
  return s.columns.filter((c) => c.present && !c.hidden);
}

/**
 * The entries of `columns` that a board can store (`TABLE_LIMITS`): none with an id over its length, and
 * at most 256. Over it the plain ones go first, from the end, where they hold no place.
 */
export function storable(entries: readonly ColumnOption[]): ColumnOption[] {
  const out = entries.filter((c) => Array.from(c.field).length <= TABLE_LIMITS.fieldRunes);
  for (let i = out.length - 1; i >= 0 && out.length > TABLE_LIMITS.columns; i--) {
    const c = out[i];
    if (c !== undefined && Object.keys(c).length === 1) out.splice(i, 1);
  }
  return out.slice(0, TABLE_LIMITS.columns);
}

/** A column entry with only its non-default members. */
function optionOf(c: ColumnState): ColumnOption {
  return {
    field: c.field,
    ...(c.width === null ? {} : { width: c.width }),
    ...(c.hidden ? { hidden: true } : {}),
    ...(c.cell === null ? {} : { cell: c.cell }),
    ...(c.align === 'auto' ? {} : { align: c.align }),
    ...c.rest,
  };
}

/**
 * `o` with the state's stored keys (sort, filters, columns, frozen) written, each removed at its
 * default; `columns` lists every column, in order, once any is not at its default or the order
 * is not the model's. Undefined when no key is left.
 */
export function writeOptions(o: VisOptions | undefined, s: TableState): VisOptions | undefined {
  const base = Object.fromEntries(
    Object.entries(o ?? {}).filter(([k]) => !['sort', 'filters', 'columns', 'frozen'].includes(k)),
  ) as VisOptions;
  const entries = s.columns.map(optionOf);
  const plain = entries.every((e) => Object.keys(e).length === 1);
  const next: VisOptions = {
    ...base,
    ...(s.sort.length === 0 ? {} : { sort: [...s.sort] }),
    ...(s.filters.length === 0 ? {} : { filters: [...s.filters] }),
    ...(plain && !s.ordered ? {} : { columns: storable(entries) }),
    ...(s.frozen === 0 ? {} : { frozen: s.frozen }),
  };
  return Object.keys(next).length === 0 ? undefined : next;
}

/**
 * A header click on `field`: asc → desc → none on the primary key (replacing any other); with
 * `add` (Shift), the key is added after the others (at most 3) or cycled in place.
 */
export function cycleSort(sort: readonly SortKey[], field: string, add: boolean): SortKey[] {
  const at = sort.findIndex((k) => k.field === field);
  const next = (k: SortKey | undefined): SortKey | null =>
    k === undefined ? { field, dir: 'asc' } : k.dir === 'asc' ? { field, dir: 'desc' } : null;
  if (!add) {
    const k = next(at === 0 ? sort[0] : undefined);
    return k === null ? [] : [k];
  }
  if (at === -1)
    return sort.length >= TABLE_LIMITS.sorts ? [...sort] : [...sort, { field, dir: 'asc' }];
  const k = next(sort[at]);
  return k === null ? sort.filter((_, i) => i !== at) : sort.map((x, i) => (i === at ? k : x));
}

const withColumns = (s: TableState, columns: ColumnState[], moved = false): TableState => ({
  ...s,
  columns,
  ordered: s.ordered || moved,
});

/** `field` moved `by` places among the shown columns; `s` itself when it cannot move. */
export function moveColumn(s: TableState, field: string, by: -1 | 1): TableState {
  const shown = visibleColumns(s);
  const i = shown.findIndex((c) => c.field === field);
  const other = shown[i + by];
  if (i === -1 || other === undefined) return s;
  const all = [...s.columns];
  const a = all.findIndex((c) => c.field === field);
  const b = all.findIndex((c) => c.field === other.field);
  const ca = all[a];
  const cb = all[b];
  if (ca === undefined || cb === undefined) return s;
  all[a] = cb;
  all[b] = ca;
  return withColumns(s, all, true);
}

/** `field` moved before (or after) `target`: a header dropped on another. */
export function dropColumn(
  s: TableState,
  field: string,
  target: string,
  after: boolean,
): TableState {
  if (field === target) return s;
  const moving = s.columns.find((c) => c.field === field);
  if (moving === undefined) return s;
  const rest = s.columns.filter((c) => c.field !== field);
  const at = rest.findIndex((c) => c.field === target);
  if (at === -1) return s;
  rest.splice(after ? at + 1 : at, 0, moving);
  return withColumns(s, rest, true);
}

const update = (s: TableState, field: string, f: (c: ColumnState) => ColumnState): TableState =>
  withColumns(
    s,
    s.columns.map((c) => (c.field === field ? f(c) : c)),
  );

/** `field`'s width, clamped to 48–800 px and rounded. */
export function setWidth(s: TableState, field: string, w: number): TableState {
  const width = Math.round(Math.min(TABLE_LIMITS.maxWidth, Math.max(TABLE_LIMITS.minWidth, w)));
  return update(s, field, (c) => ({ ...c, width }));
}

export function setHidden(s: TableState, field: string, hidden: boolean): TableState {
  return update(s, field, (c) => ({ ...c, hidden }));
}

/** The filter of `field` replaced (null: removed); the others keep their order. */
export function setFilter(s: TableState, field: string, f: ColumnFilter | null): TableState {
  const rest = s.filters.filter((x) => x.field !== field);
  return { ...s, filters: f === null ? rest : [...rest, f] };
}

/** The frozen count, 0 to 3. */
export function setFrozen(s: TableState, n: number): TableState {
  return { ...s, frozen: Math.min(TABLE_LIMITS.frozen, Math.max(0, Math.round(n))) };
}

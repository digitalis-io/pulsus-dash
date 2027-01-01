/**
 * The table view's core (T22 §4.7.2, T22-024, T22-026): filter → sort → group over a table model,
 * as an `order` of row indices. Pure and synchronous: the main thread runs it up to 2 000 rows
 * (through `view.ts`) and the table worker above (`viewClient.ts`). Filters combine with `and`; an
 * invalid one is reported in `issues`, by catalogue id, and filters nothing. Sorting is stable with
 * nulls last in both directions and ties broken by the row key; groups are ordered worst state
 * first, then by value.
 *
 * No user-facing text is made here: the worker bundle must not hold the message catalogue
 * (ADR-0042, `ci:worker-allowlist`), so `view.ts` resolves each issue with `t` on the main thread.
 */
import type { State } from '../../data/frames';
import { matcherOf, type Budget } from '../../security/matcher';
import { compare, evaluate, parseExpr, type CellReader, type Cmp } from './expr';
import { fieldOf, rank, rowWorst, type TableModel } from './model';

export type { Cmp };

export type ColumnFilter = { readonly field: string } & (
  | { readonly op: 'contains'; readonly text: string }
  | { readonly op: 'regex'; readonly pattern: string }
  | { readonly op: 'cmp'; readonly cmp: Cmp; readonly value: number }
  | { readonly op: 'between'; readonly from: number; readonly to: number }
  | { readonly op: 'expr'; readonly expr: string }
);

export interface SortKey {
  readonly field: string;
  readonly dir: 'asc' | 'desc';
}

export interface TableQuery {
  /** At most 3 keys are used. */
  readonly sort: readonly SortKey[];
  readonly filters: readonly ColumnFilter[];
  /** Keep the rows with a non-OK state (T22-023). */
  readonly issuesOnly: boolean;
  readonly groupBy: string | null;
}

export interface ViewGroup {
  readonly value: string;
  /** `order[from, to)`. */
  readonly from: number;
  readonly to: number;
  readonly worst: State | null;
}

/** The catalogue id of an invalid filter's message. */
export type FilterIssueId =
  | 'table.filter.expr'
  | 'table.filter.unknownField'
  | 'table.filter.regexLong'
  | 'table.filter.regexInvalid'
  | 'table.filter.regexWork';

/** An invalid filter: its index in `filters`, and its message's catalogue id and values. */
export interface FilterIssue {
  readonly index: number;
  readonly id: FilterIssueId;
  readonly values: Readonly<Record<string, string>>;
}

/** A view before its filter messages are resolved (what the worker replies). */
export interface ViewCore {
  readonly order: Uint32Array;
  readonly total: number;
  readonly shown: number;
  readonly groups: readonly ViewGroup[] | null;
  readonly issues: readonly FilterIssue[];
}

/** What the view reads of a model: the worker holds only these. */
export type ViewModel = Pick<
  TableModel,
  'fields' | 'n' | 'keys' | 'num' | 'str' | 'dict' | 'states'
>;

export const NO_QUERY: TableQuery = Object.freeze({
  sort: Object.freeze([]),
  filters: Object.freeze([]),
  issuesOnly: false,
  groupBy: null,
});

export const MAX_SORT_KEYS = 3;
export const MAX_REGEX = 256;
/** Steps of a pattern over all cells of a column: some 100 ms on the page's own thread, and some seconds in the worker. */
const MAX_REGEX_STEPS = 10_000_000;
export const MAX_REGEX_STEPS_WORKER = 500_000_000;
/** Steps between two looks at whether the answer is still wanted: some 20 ms. */
const REGEX_STEPS_A_TURN = 2_000_000;

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'variant' });

/** Per dictionary: each code's rank in collated order (code 0, the empty cell, is 0). */
const ranks = new WeakMap<readonly string[], Uint32Array>();
/** Per dictionary: each entry NFC-normalised and lower-cased, for `contains`. */
const folded = new WeakMap<readonly string[], string[]>();

function rankOf(dict: readonly string[]): Uint32Array {
  let r = ranks.get(dict);
  if (r !== undefined) return r;
  const codes = Array.from({ length: Math.max(0, dict.length - 1) }, (_, i) => i + 1);
  codes.sort((a, b) => collator.compare(dict[a] ?? '', dict[b] ?? '') || a - b);
  r = new Uint32Array(dict.length);
  codes.forEach((c, i) => (r[c] = i + 1));
  ranks.set(dict, r);
  return r;
}

const fold = (s: string): string => s.normalize('NFC').toLowerCase();

function foldedOf(dict: readonly string[]): string[] {
  let f = folded.get(dict);
  if (f === undefined) {
    f = dict.map(fold);
    folded.set(dict, f);
  }
  return f;
}

/** The raw text of a cell (`cellText` on a view model). */
function text(m: ViewModel, id: string, row: number): string {
  const codes = m.str.get(id);
  if (codes !== undefined) return m.dict[codes[row] ?? 0] ?? '';
  const v = m.num.get(id)?.[row];
  return v === undefined || Number.isNaN(v) ? '' : String(v);
}

function reader(m: ViewModel): CellReader {
  return {
    num: (id, row) => m.num.get(id)?.[row] ?? NaN,
    text: (id, row) => text(m, id, row),
    isText: (id) => m.str.has(id),
  };
}

/** A cell as a number: a number column's value, or a string column's text as a number. */
function numberAt(m: ViewModel, id: string, row: number): number {
  const a = m.num.get(id);
  if (a !== undefined) return a[row] ?? NaN;
  const s = text(m, id, row);
  return s === '' ? NaN : Number(s);
}

type Test = (row: number) => boolean;

type Issue = Omit<FilterIssue, 'index'>;

/** Work that rests now and then, so that whoever does it can look around, and leave it. */
export type Work<T> = Generator<undefined, T>;

/** Does it in one go. */
export function atOnce<T>(work: Work<T>): T {
  for (;;) {
    const turn = work.next();
    if (turn.done === true) return turn.value;
  }
}

/** The row test of filter `f`, or why it is invalid. */
function* compile(m: ViewModel, f: ColumnFilter, budget: Budget): Work<Test | Issue> {
  if (f.op === 'expr') {
    const p = parseExpr(f.expr);
    if (!p.ok) return { id: 'table.filter.expr', values: { reason: p.message } };
    const missing = p.fields.find((id) => fieldOf(m, id) === undefined);
    if (missing !== undefined)
      return { id: 'table.filter.unknownField', values: { field: missing } };
    const r = reader(m);
    return (row) => evaluate(p.expr, r, row);
  }
  if (fieldOf(m, f.field) === undefined)
    return { id: 'table.filter.unknownField', values: { field: f.field } };
  switch (f.op) {
    case 'contains': {
      const needle = fold(f.text);
      const codes = m.str.get(f.field);
      if (codes !== undefined) {
        const fd = foldedOf(m.dict);
        return (row) => (fd[codes[row] ?? 0] ?? '').includes(needle);
      }
      return (row) => fold(text(m, f.field, row)).includes(needle);
    }
    case 'regex': {
      if (Array.from(f.pattern).length > MAX_REGEX)
        return { id: 'table.filter.regexLong', values: {} };
      // A `.*` at either end changes nothing of whether it is found, and costs much.
      const pattern = matcherOf(f.pattern, { isBrowser: true, isCore: true });
      if (typeof pattern === 'string') return { id: 'table.filter.regexInvalid', values: {} };
      const fits = new Map<string, boolean>();
      let rest = budget.left - REGEX_STEPS_A_TURN;
      for (let row = 0; row < m.n; row++) {
        const cell = text(m, f.field, row);
        if (fits.has(cell)) continue;
        if (budget.left >= 0) fits.set(cell, pattern.isIn(cell, budget));
        if (budget.left < 0) return { id: 'table.filter.regexWork', values: {} };
        if (budget.left < rest) {
          yield;
          rest = budget.left - REGEX_STEPS_A_TURN;
        }
      }
      return (row) => fits.get(text(m, f.field, row)) === true;
    }
    case 'cmp':
      return (row) => {
        const v = numberAt(m, f.field, row);
        return !Number.isNaN(v) && compare(v, f.cmp, f.value);
      };
    case 'between': {
      const lo = Math.min(f.from, f.to);
      const hi = Math.max(f.from, f.to);
      return (row) => {
        const v = numberAt(m, f.field, row);
        return v >= lo && v <= hi;
      };
    }
  }
}

/** A sort key's column, ready to compare: numbers (NaN null) or string ranks (0 null). */
type KeyColumn =
  | { readonly kind: 'num'; readonly a: Float64Array; readonly sign: 1 | -1 }
  | {
      readonly kind: 'rank';
      readonly a: Uint32Array;
      readonly r: Uint32Array;
      readonly sign: 1 | -1;
    };

function keyColumns(m: ViewModel, sort: readonly SortKey[]): KeyColumn[] {
  const out: KeyColumn[] = [];
  for (const k of sort.slice(0, MAX_SORT_KEYS)) {
    const sign = k.dir === 'asc' ? 1 : -1;
    const num = m.num.get(k.field);
    if (num !== undefined) {
      out.push({ kind: 'num', a: num, sign });
      continue;
    }
    const codes = m.str.get(k.field);
    if (codes !== undefined) out.push({ kind: 'rank', a: codes, r: rankOf(m.dict), sign });
  }
  return out;
}

function compareRows(m: ViewModel, cols: readonly KeyColumn[], x: number, y: number): number {
  for (const c of cols) {
    if (c.kind === 'num') {
      const a = c.a[x] ?? NaN;
      const b = c.a[y] ?? NaN;
      const an = Number.isNaN(a);
      const bn = Number.isNaN(b);
      if (an || bn) {
        if (an && bn) continue;
        return an ? 1 : -1;
      }
      if (a !== b) return a < b ? -c.sign : c.sign;
    } else {
      const a = c.r[c.a[x] ?? 0] ?? 0;
      const b = c.r[c.a[y] ?? 0] ?? 0;
      if (a === 0 || b === 0) {
        if (a === b) continue;
        return a === 0 ? 1 : -1;
      }
      if (a !== b) return a < b ? -c.sign : c.sign;
    }
  }
  const kx = m.keys[x] ?? '';
  const ky = m.keys[y] ?? '';
  return kx < ky ? -1 : kx > ky ? 1 : x - y;
}

const worse = (a: State | null, b: State | null): State | null =>
  b === null ? a : a === null || rank(b) > rank(a) ? b : a;

function groupRows(
  m: ViewModel,
  order: number[],
  by: string,
): { order: number[]; groups: ViewGroup[] } {
  const byValue = new Map<string, { rows: number[]; worst: State | null }>();
  for (const row of order) {
    const v = text(m, by, row);
    let g = byValue.get(v);
    if (g === undefined) {
      g = { rows: [], worst: null };
      byValue.set(v, g);
    }
    g.rows.push(row);
    g.worst = worse(g.worst, rowWorst(m, row));
  }
  const list = [...byValue.entries()].sort(([va, a], [vb, b]) => {
    const d = (b.worst === null ? -1 : rank(b.worst)) - (a.worst === null ? -1 : rank(a.worst));
    return d !== 0 ? d : collator.compare(va, vb);
  });
  const out: number[] = [];
  const groups: ViewGroup[] = [];
  for (const [value, g] of list) {
    groups.push({ value, from: out.length, to: out.length + g.rows.length, worst: g.worst });
    out.push(...g.rows);
  }
  return { order: out, groups };
}

/** The view of `m` under `q`: filter → sort → group, with each invalid filter's issue. All filters share the page's time. */
export function tableViewCore(m: ViewModel, q: TableQuery): ViewCore {
  const budget = { left: MAX_REGEX_STEPS };
  return atOnce(tableViewWork(m, q, () => budget));
}

/** The same with rests in between, as a large table may take seconds; each filter asks for its budget. */
export function* tableViewWork(
  m: ViewModel,
  q: TableQuery,
  budgetOf: () => Budget,
): Work<ViewCore> {
  const issues: FilterIssue[] = [];
  const tests: Test[] = [];
  for (const [index, f] of q.filters.entries()) {
    const c = yield* compile(m, f, budgetOf());
    if (typeof c === 'function') tests.push(c);
    else issues.push({ index, ...c });
  }
  if (q.issuesOnly) {
    tests.push((row) => {
      const w = rowWorst(m, row);
      return w !== null && rank(w) >= 1;
    });
  }
  let order: number[] = [];
  for (let row = 0; row < m.n; row++) if (tests.every((test) => test(row))) order.push(row);
  const cols = keyColumns(m, q.sort);
  if (cols.length > 0) order.sort((x, y) => compareRows(m, cols, x, y));
  let groups: ViewGroup[] | null = null;
  if (q.groupBy !== null && fieldOf(m, q.groupBy) !== undefined) {
    const g = groupRows(m, order, q.groupBy);
    order = g.order;
    groups = g.groups;
  }
  return { order: Uint32Array.from(order), total: m.n, shown: order.length, groups, issues };
}

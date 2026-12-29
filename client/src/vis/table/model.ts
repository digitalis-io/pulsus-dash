/**
 * The table model (T22 §4.7.2, T22-024; VIZ-100): the rows, columns, keys and states of a table
 * built from every result shape with no user transformation. One row per series (label columns,
 * then the value or one column per reducer), one row per timestamp (`rows: 'time'`), and the
 * rows of two to four refs, one after another after a `Query` column or outer-joined on the
 * `joinBy` labels. Columns are typed arrays (numbers as `Float64Array`, strings as `Uint32Array`
 * codes into one dictionary) so the table worker can take them. The DOM grid (#414), the GPU text
 * grid (#419) and the 3D column field (#420) all read this one model through `cellNumber`,
 * `cellText` and `cellState`.
 */
import { refKey } from '../../boards/mergeRuns';
import type { QueryRef } from '../../boards/panelQueries';
import type { Completeness } from '../../data/decode';
import type { Coverage, Labels, Reducer, SeriesFrame, State } from '../../data/frames';
import { xxh3Hex } from '../../data/xxh3';
import type { FieldFormat } from '../../engine/api';
import type { Unit } from '../../i18n/format';
import { t, type MessageId } from '../../i18n/t';
import type { ExploreResult } from '../autovis';
import { SCALAR_KEY } from '../framePlan';
import { seriesDisplayName } from '../legendFormat';
import { zeroNulls } from '../interpolation';
import { mergeDuplicates, reduceSeries } from '../reduce';
import { SEVERITY, stateOf, type Thresholds } from '../thresholds';

export type FieldType = 'string' | 'number' | 'time' | 'json';

/** How a column's cells read (board spec v36, #888): its own unit, decimals and no-value text. */
export interface ColumnFormat extends FieldFormat {
  /** The number is a time, in these since 1970: the cell shows it in the board's zone. */
  readonly date: 'ms' | 's' | null;
}

/**
 * A column. `id` is stable (a label key, `Value`, `Last`, `Last #A`, …), and what sorts, filters,
 * links and stored columns go by; `header` is shown: `name`, or an override's display name
 * (`columns.ts`).
 */
export interface TableField {
  readonly id: string;
  /** The built-in header, which the overrides match. */
  readonly name: string;
  readonly header: string;
  readonly type: FieldType;
  /** The panel unit on value columns; null on labels, `Query`, `Series` and `Time`. */
  readonly unit: Unit | null;
  /** The ref of a joined value column, or of a time column of a multi-query panel. */
  readonly ref: QueryRef | null;
  /** The reducer of a value column. */
  readonly reducer: Reducer | null;
  /** How its cells read; absent: in `unit`, at three digits. */
  readonly format?: ColumnFormat;
  /** Thresholds of its own judge it (board spec v44, T28-003). */
  readonly judged?: true;
  /** A series' own column over time: its labels. */
  readonly labels?: Labels;
}

export interface TableModel {
  readonly fields: readonly TableField[];
  /** Rows. */
  readonly n: number;
  /** A series row's series key, `j:<xxh3>` for a joined row, `t:<ms>` for a time row. */
  readonly keys: readonly string[];
  /** A joined row's series keys; null on the other rows. */
  readonly members: readonly (readonly string[] | null)[];
  /** Number and time columns by field id; NaN is an empty cell. */
  readonly num: ReadonlyMap<string, Float64Array>;
  /** String columns by field id: codes into `dict`; code 0 is the empty cell. */
  readonly str: ReadonlyMap<string, Uint32Array>;
  readonly dict: readonly string[];
  /** Value columns' states by field id (`stateCode`, `STATE_NONE`), by their own thresholds or the panel's; empty without. */
  readonly states: ReadonlyMap<string, Uint8Array>;
  /**
   * What the value mappings of a column make of its cells (`columns.ts`, T28-005), by field id: where a cell's state
   * or colour is a mapping's (`lookCode`), and the texts of a string column, by the codes into `dict`.
   */
  readonly looks?: ReadonlyMap<string, Uint8Array>;
  readonly texts?: ReadonlyMap<string, readonly (string | undefined)[]>;
  /** A series row's series (range results only), by row key; null when there is none. */
  readonly spark: ReadonlyMap<string, SeriesFrame> | null;
  readonly coverage: Coverage;
}

export interface TableOptions {
  readonly rows: 'series' | 'time';
  /** 1–7 distinct reducers; range results only. */
  readonly reducers: readonly Reducer[];
  readonly labels: 'columns' | 'name';
  /** Two or more refs: outer-join on these labels; empty = the refs' rows one after another. */
  readonly joinBy: readonly string[];
}

export const DEFAULT_TABLE_OPTIONS: TableOptions = Object.freeze({
  rows: 'series',
  reducers: Object.freeze(['last'] as const),
  labels: 'columns',
  joinBy: Object.freeze([]),
});

/** One ref's result (#204): its letter, its own legend name, and what it returned. */
export interface RefResult {
  readonly ref: QueryRef;
  readonly legendFormat: string | null;
  readonly result: ExploreResult;
}

export interface TableContext {
  readonly unit: Unit;
  readonly thresholds: Thresholds | null;
  /** The panel's legend name (T22-018), for `Series` cells and time columns. */
  readonly legendFormat: string | null;
  /**
   * The table has several queries, whether or not all have answered: the ids of its columns go by that.
   * Absent: by the results.
   */
  readonly several?: boolean;
}

/** The states in code order; a non-OK code equals its `SEVERITY`. */
const STATES: readonly State[] = ['ok', 'watch', 'degraded', 'failing', 'unknown'];
/** No state: the column has no thresholds. */
export const STATE_NONE = 255;

export function stateCode(s: State): number {
  return STATES.indexOf(s);
}

export function stateOfCode(c: number): State | null {
  return STATES[c] ?? null;
}

/** The reducers' headers (T22-003): `Last`, `Mean`, … */
const REDUCER_HEADER: Readonly<Record<Reducer, MessageId>> = {
  last: 'editor.options.reducer.last',
  first: 'editor.options.reducer.first',
  mean: 'editor.options.reducer.mean',
  min: 'editor.options.reducer.min',
  max: 'editor.options.reducer.max',
  sum: 'editor.options.reducer.sum',
  count: 'editor.options.reducer.count',
};
/** Stable ids of the reducer columns (saved in `columns`, `sort`, `filters`): never translated. */
const REDUCER_ID: Readonly<Record<Reducer, string>> = {
  last: 'Last',
  first: 'First',
  mean: 'Mean',
  min: 'Min',
  max: 'Max',
  sum: 'Sum',
  count: 'Count',
};

export const VALUE_ID = 'Value';
export const TIME_ID = 'Time';
export const QUERY_ID = 'Query';
export const SERIES_ID = 'Series';

/** One series of one ref after the T22-003 merge, keyed as the merged line panel keys it. */
interface Row {
  readonly ref: QueryRef;
  readonly s: SeriesFrame;
  readonly source: 'instant' | 'range';
  readonly legendFormat: string | null;
  /** A LogQL count of log lines (`countLike`): a step with no sample reads 0 (T27-002). */
  readonly count?: true;
}

/** A column to build: its field and how a row fills it. */
interface Spec {
  readonly field: TableField;
  readonly fill:
    | { readonly kind: 'label'; readonly key: string }
    | { readonly kind: 'query' }
    | { readonly kind: 'series' }
    | { readonly kind: 'time' }
    | { readonly kind: 'value'; readonly reducer: Reducer };
}

/** The states' codes of a column's numbers by `th`. */
export function statesOf(vs: Float64Array, th: Thresholds): Uint8Array {
  const out = new Uint8Array(vs.length);
  for (let r = 0; r < vs.length; r++) {
    const st = stateOf(th, vs[r] ?? NaN);
    out[r] = st === null ? STATE_NONE : stateCode(st);
  }
  return out;
}

/** Column builders: numbers, strings into the shared dictionary, and states. */
class Columns {
  readonly num = new Map<string, Float64Array>();
  readonly str = new Map<string, Uint32Array>();
  readonly states = new Map<string, Uint8Array>();
  readonly dict: string[] = [''];
  private readonly codes = new Map<string, number>([['', 0]]);

  constructor(readonly n: number) {}

  number(id: string): Float64Array {
    const a = new Float64Array(this.n).fill(NaN);
    this.num.set(id, a);
    return a;
  }

  string(id: string): Uint32Array {
    const a = new Uint32Array(this.n);
    this.str.set(id, a);
    return a;
  }

  code(s: string): number {
    let c = this.codes.get(s);
    if (c === undefined) {
      c = this.dict.length;
      this.dict.push(s);
      this.codes.set(s, c);
    }
    return c;
  }

  /** The states of every number column in `ids`; none without thresholds. */
  fillStates(ids: readonly string[], th: Thresholds | null): void {
    if (th === null) return;
    for (const id of ids) {
      const vs = this.num.get(id);
      if (vs !== undefined) this.states.set(id, statesOf(vs, th));
    }
  }
}

/** Specs with unique ids: a repeated id (and its header) gets ` (2)`, ` (3)`, … in order. */
function unique<S extends { readonly field: TableField }>(specs: readonly S[]): S[] {
  const seen = new Set<string>();
  return specs.map((s) => {
    let id = s.field.id;
    let k = 1;
    while (seen.has(id)) {
      k += 1;
      id = `${s.field.id} (${String(k)})`;
    }
    seen.add(id);
    if (k === 1) return s;
    const name = `${s.field.header} (${String(k)})`;
    return { ...s, field: { ...s.field, id, name, header: name } };
  });
}

const field = (
  id: string,
  header: string,
  type: FieldType,
  extra: Partial<Pick<TableField, 'unit' | 'ref' | 'reducer' | 'labels'>> = {},
): TableField => ({
  id,
  name: header,
  header,
  type,
  unit: extra.unit ?? null,
  ref: extra.ref ?? null,
  reducer: extra.reducer ?? null,
  ...(extra.labels === undefined ? {} : { labels: extra.labels }),
});

/** Label keys as columns: `__name__` first, then by how many rows have the key, then by key. */
function labelKeys(labels: readonly Labels[]): string[] {
  const count = new Map<string, number>();
  for (const l of labels) for (const k of Object.keys(l)) count.set(k, (count.get(k) ?? 0) + 1);
  return [...count.keys()].sort((a, b) => {
    if (a === '__name__' || b === '__name__') return a === '__name__' ? -1 : 1;
    const d = (count.get(b) ?? 0) - (count.get(a) ?? 0);
    if (d !== 0) return d;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

const EMPTY: Completeness = Object.freeze({
  truncated: false,
  warnings: [],
  infos: [],
  queryId: null,
  dataAgeMs: null,
  readCache: null,
  readCacheThroughMs: null,
});

/** Every run's completeness as one: truncated if any is, warnings and notes concatenated. */
function mergedCompleteness(rs: readonly ExploreResult[]): Completeness {
  const first = rs[0]?.completeness;
  if (first === undefined) return EMPTY;
  return {
    ...first,
    truncated: rs.some((r) => r.completeness.truncated),
    warnings: rs.flatMap((r) => r.completeness.warnings),
    infos: rs.flatMap((r) => r.completeness.infos),
  };
}

/** `s` with every missing value 0: a count's sparkline (T27-002). */
function zeroedSeries(s: SeriesFrame): SeriesFrame {
  return { ...s, values: zeroNulls(s.values) };
}

/** The rows of every ref: each ref's series merged by key (T22-003), keyed per ref (#204). */
function collect(
  results: readonly RefResult[],
  multi: boolean,
): {
  rows: Row[];
  duplicates: number;
  conflicts: number;
} {
  const rows: Row[] = [];
  let duplicates = 0;
  let conflicts = 0;
  for (const r of results) {
    const res = r.result;
    if (res.kind === 'string') continue;
    if (res.kind === 'scalar') {
      const s: SeriesFrame = {
        key: multi ? refKey(r.ref, SCALAR_KEY) : SCALAR_KEY,
        labels: {},
        timestamps: new Float64Array([res.scalar.timestampMs]),
        values: new Float64Array([res.scalar.value]),
      };
      rows.push({ ref: r.ref, s, source: 'instant', legendFormat: r.legendFormat });
      continue;
    }
    const m = mergeDuplicates(res.series, res.source);
    duplicates += m.duplicates;
    conflicts += m.conflicts;
    for (const s of m.series) {
      rows.push({
        ref: r.ref,
        s: multi ? { ...s, key: refKey(r.ref, s.key) } : s,
        source: res.source,
        legendFormat: r.legendFormat,
        ...(res.countLike === true ? { count: true as const } : {}),
      });
    }
  }
  return { rows, duplicates, conflicts };
}

/**
 * The value columns: `Value` when every answer is an instant one, else one per reducer. By the kind of
 * the answers, not of their series: a query without any now keeps its columns' ids.
 */
function valueSpecs(
  results: readonly RefResult[],
  o: TableOptions,
  unit: Unit,
  ref: QueryRef | null,
) {
  const suffix = ref === null ? '' : ` #${ref}`;
  if (results.every(({ result: r }) => r.kind !== 'series' || r.source === 'instant')) {
    const f = field(VALUE_ID + suffix, t('table.field.value') + suffix, 'number', {
      unit,
      ref,
      reducer: 'last',
    });
    return [{ field: f, fill: { kind: 'value', reducer: 'last' } } as const];
  }
  const reducers: readonly Reducer[] = o.reducers.length === 0 ? ['last'] : o.reducers;
  return [...new Set(reducers)].map(
    (rd) =>
      ({
        field: field(REDUCER_ID[rd] + suffix, t(REDUCER_HEADER[rd]) + suffix, 'number', {
          unit,
          ref,
          reducer: rd,
        }),
        fill: { kind: 'value', reducer: rd },
      }) as const,
  );
}

/** What every builder returns before the coverage. */
interface Built {
  readonly fields: TableField[];
  readonly keys: string[];
  readonly members: (readonly string[] | null)[];
  readonly cols: Columns;
  readonly spark: Map<string, SeriesFrame> | null;
  readonly conflicts: number;
}

const valueIds = (specs: readonly Spec[]): string[] =>
  specs.filter((s) => s.fill.kind === 'value').map((s) => s.field.id);

/** One row per series: one ref, or several after a `Query` column. */
function seriesRows(
  results: readonly RefResult[],
  rows: readonly Row[],
  o: TableOptions,
  ctx: TableContext,
  multi: boolean,
): Built {
  const cols = new Columns(rows.length);
  const head: Spec[] = [];
  if (multi)
    head.push({
      field: field(QUERY_ID, t('table.field.query'), 'string'),
      fill: { kind: 'query' },
    });
  if (o.labels === 'name') {
    head.push({
      field: field(SERIES_ID, t('table.field.series'), 'string'),
      fill: { kind: 'series' },
    });
  } else {
    for (const k of labelKeys(rows.map((r) => r.s.labels)))
      head.push({ field: field(k, k, 'string'), fill: { kind: 'label', key: k } });
  }
  const specs = unique<Spec>([...head, ...valueSpecs(results, o, ctx.unit, null)]);
  for (const sp of specs) {
    const id = sp.field.id;
    const fill = sp.fill;
    if (fill.kind === 'value') {
      const c = cols.number(id);
      rows.forEach((r, i) => (c[i] = reduceSeries(r.s, fill.reducer)));
      continue;
    }
    const c = cols.string(id);
    rows.forEach((r, i) => {
      const text =
        fill.kind === 'label'
          ? (r.s.labels[fill.key] ?? '')
          : fill.kind === 'query'
            ? r.ref
            : seriesDisplayName(r.s, r.legendFormat ?? ctx.legendFormat);
      c[i] = cols.code(text);
    });
  }
  cols.fillStates(valueIds(specs), ctx.thresholds);
  const ranged = rows.filter((r) => r.source === 'range');
  return {
    fields: specs.map((s) => s.field),
    keys: rows.map((r) => r.s.key),
    members: rows.map(() => null),
    cols,
    // A count's sparkline draws a step with no sample as 0 (T27-002); its reducers keep the samples.
    spark:
      ranged.length === 0
        ? null
        : new Map(ranged.map((r) => [r.s.key, r.count === true ? zeroedSeries(r.s) : r.s])),
    conflicts: 0,
  };
}

const SEP = 0xff;

/** The canonical tuple: each `joinBy` key and its value (absent = ''), each ended by 0xFF. */
function canonical(joinBy: readonly string[], values: readonly string[]): Uint8Array {
  const enc = new TextEncoder();
  const parts: number[] = [];
  joinBy.forEach((k, i) => {
    parts.push(...enc.encode(k), SEP, ...enc.encode(values[i] ?? ''), SEP);
  });
  return Uint8Array.from(parts);
}

/**
 * The outer join of 2–4 refs on the tuple of `joinBy` values: one row per distinct tuple in
 * first-seen order (refs in display order), the `joinBy` columns, then each ref's value columns.
 * Two series of one ref with one tuple keep the larger value per column: one conflict each.
 */
function joinRows(
  results: readonly RefResult[],
  rows: readonly Row[],
  o: TableOptions,
  ctx: TableContext,
): Built {
  const tuples = new Map<string, number>();
  const tupleValues: string[][] = [];
  const members: string[][] = [];
  const rowOf = rows.map((r) => {
    const values = o.joinBy.map((k) => r.s.labels[k] ?? '');
    const id = JSON.stringify(values);
    let at = tuples.get(id);
    if (at === undefined) {
      at = tupleValues.length;
      tuples.set(id, at);
      tupleValues.push(values);
      members.push([]);
    }
    members[at]?.push(r.s.key);
    return at;
  });
  const n = tupleValues.length;
  const cols = new Columns(n);
  const refs = [...new Set(results.map((r) => r.ref))];
  const head: Spec[] = o.joinBy.map((k) => ({
    field: field(k, k, 'string'),
    fill: { kind: 'label', key: k },
  }));
  const perRef: { ref: QueryRef; spec: Spec }[] = refs.flatMap((ref) =>
    valueSpecs(
      results.filter((r) => r.ref === ref),
      o,
      ctx.unit,
      ref,
    ).map((spec) => ({ ref, spec })),
  );
  const specs = unique<Spec>([...head, ...perRef.map((p) => p.spec)]);
  specs.slice(0, head.length).forEach((sp, k) => {
    const c = cols.string(sp.field.id);
    for (let i = 0; i < n; i++) c[i] = cols.code(tupleValues[i]?.[k] ?? '');
  });
  let conflicts = 0;
  for (const ref of refs) {
    const own = perRef
      .map((p, k) => ({ ref: p.ref, spec: specs[head.length + k] }))
      .filter((p) => p.ref === ref);
    const arrays = own.map((p) => (p.spec === undefined ? null : cols.number(p.spec.field.id)));
    const seen = new Uint8Array(n);
    rows.forEach((r, ri) => {
      if (r.ref !== ref) return;
      const i = rowOf[ri] ?? 0;
      if (seen[i] === 1) conflicts += 1;
      seen[i] = 1;
      own.forEach((p, k) => {
        const a = arrays[k];
        const fill = p.spec?.fill;
        if (a === null || a === undefined || fill?.kind !== 'value') return;
        const x = reduceSeries(r.s, fill.reducer);
        const was = a[i] ?? NaN;
        a[i] = Number.isNaN(was) ? x : Number.isNaN(x) ? was : Math.max(was, x);
      });
    });
  }
  cols.fillStates(valueIds(specs), ctx.thresholds);
  return {
    fields: specs.map((s) => s.field),
    keys: tupleValues.map((v) => `j:${xxh3Hex(canonical(o.joinBy, v))}`),
    members,
    cols,
    spark: null,
    conflicts,
  };
}

/**
 * One row per timestamp of the union, ascending: `Time`, then one column per series named by
 * T22-018 (a name two refs share gets ` · <ref>`). Rows are keyed `t:<ms>`.
 */
function timeRows(rows: readonly Row[], ctx: TableContext, multi: boolean): Built {
  const stamps = new Set<number>();
  for (const r of rows) for (const ts of r.s.timestamps) stamps.add(ts);
  const times = [...stamps].sort((a, b) => a - b);
  const index = new Map(times.map((ts, i) => [ts, i]));
  const cols = new Columns(times.length);
  const scalar = (r: Row): boolean =>
    Object.keys(r.s.labels).length === 0 && r.s.name === undefined;
  const names = rows.map((r) =>
    scalar(r) ? t('table.field.value') : seriesDisplayName(r.s, r.legendFormat ?? ctx.legendFormat),
  );
  const refsOf = new Map<string, Set<QueryRef>>();
  rows.forEach((r, i) => {
    const nm = names[i] ?? '';
    refsOf.set(nm, (refsOf.get(nm) ?? new Set()).add(r.ref));
  });
  const valueSpecsOf: Spec[] = rows.map((r, i) => {
    const base = names[i] ?? '';
    const name = (refsOf.get(base)?.size ?? 0) > 1 ? `${base} · ${r.ref}` : base;
    const id = scalar(r) && !multi ? VALUE_ID : name;
    return {
      field: field(id, name, 'number', {
        unit: ctx.unit,
        ref: multi ? r.ref : null,
        labels: r.s.labels,
      }),
      fill: { kind: 'value', reducer: 'last' },
    };
  });
  const specs = unique<Spec>([
    { field: field(TIME_ID, t('table.field.time'), 'time'), fill: { kind: 'time' } },
    ...valueSpecsOf,
  ]);
  cols.number(specs[0]?.field.id ?? TIME_ID).set(times);
  rows.forEach((r, k) => {
    const c = cols.number(specs[k + 1]?.field.id ?? '');
    for (let i = 0; i < r.s.timestamps.length; i++) {
      const at = index.get(r.s.timestamps[i] ?? NaN);
      if (at !== undefined) c[at] = r.s.values[i] ?? NaN;
    }
    // A count reads 0 at a time it has no sample (T27-002, owner decision 2026-12-01).
    if (r.count === true) {
      for (let i = 0; i < c.length; i++) if (!Number.isFinite(c[i] ?? NaN)) c[i] = 0;
    }
  });
  cols.fillStates(valueIds(specs), ctx.thresholds);
  return {
    fields: specs.map((s) => s.field),
    keys: times.map((ts) => `t:${String(ts)}`),
    members: times.map(() => null),
    cols,
    spark: null,
    conflicts: 0,
  };
}

/** A cell's look: 0 none by a mapping, 1 a mapped state (in `states`), 2 and more a series colour's index. */
export const lookCode = (colourIndex?: number): number =>
  colourIndex === undefined ? 1 : 2 + colourIndex;

/** What a value mapping gives a cell: a state of its own, or a series colour (0..7); null: neither. */
export function cellLook(m: TableModel, fieldId: string, row: number): 'state' | number | null {
  const c = m.looks?.get(fieldId)?.[row] ?? 0;
  return c === 0 ? null : c === 1 ? 'state' : c - 2;
}

/** The worst non-OK state over every state column; null when none is non-OK. */
export function worstState(states: ReadonlyMap<string, Uint8Array>): State | null {
  let worst = 0;
  for (const a of states.values())
    for (const c of a) if (c !== STATE_NONE && c <= 3 && c > worst) worst = c;
  return worst === 0 ? null : (STATES[worst] ?? null);
}

/**
 * The table of `results` (T22-024): see the module doc and T22 §4.7.2's table. `base` is the
 * T22-012 baseline run; the coverage carries its completeness (the `delta` cell, #416, reads its
 * values). A string result gives no rows; with one ref, `joinBy` is ignored.
 */
export function tableModel(
  results: readonly RefResult[],
  base: ExploreResult | null,
  o: TableOptions,
  ctx: TableContext,
): TableModel {
  const multi = ctx.several ?? results.length > 1;
  const { rows, duplicates, conflicts } = collect(results, multi);
  const timed = results.some(
    (r) =>
      r.result.kind === 'scalar' || (r.result.kind === 'series' && r.result.source === 'range'),
  );
  let b: Built;
  if (results.length === 0)
    b = { fields: [], keys: [], members: [], cols: new Columns(0), spark: null, conflicts: 0 };
  else if (o.rows === 'time' && timed) b = timeRows(rows, ctx, multi);
  else if (multi && o.joinBy.length > 0) b = joinRows(results, rows, o, ctx);
  else b = seriesRows(results, rows, o, ctx, multi);
  const n = b.keys.length;
  const coverage: Coverage = {
    total: n,
    drawn: n,
    keptMin: false,
    keptMax: false,
    keptWorst: 0,
    omittedWorst: 0,
    worstState: worstState(b.cols.states),
    outside: 0,
    duplicates,
    conflicts: conflicts + b.conflicts,
    query: mergedCompleteness(results.map((r) => r.result)),
    baseline: base?.completeness ?? null,
  };
  return {
    fields: b.fields,
    n,
    keys: b.keys,
    members: b.members,
    num: b.cols.num,
    str: b.cols.str,
    dict: b.cols.dict,
    states: b.cols.states,
    spark: b.spark,
    coverage,
  };
}

/** The number in `field` at `row`: NaN for an empty cell, a string column or an unknown field. */
export function cellNumber(m: TableModel, fieldId: string, row: number): number {
  return m.num.get(fieldId)?.[row] ?? NaN;
}

/**
 * The raw text of a cell: a string as it is, a number as `String(v)`, '' for an empty cell. The
 * filters read it; the grid formats numbers with the field unit instead.
 */
export function cellText(m: TableModel, fieldId: string, row: number): string {
  const codes = m.str.get(fieldId);
  if (codes !== undefined) return m.dict[codes[row] ?? 0] ?? '';
  const v = m.num.get(fieldId)?.[row];
  return v === undefined || Number.isNaN(v) ? '' : String(v);
}

/** A cell's state; null without thresholds. */
export function cellState(m: TableModel, fieldId: string, row: number): State | null {
  const c = m.states.get(fieldId)?.[row];
  return c === undefined ? null : stateOfCode(c);
}

/** Worse is larger: ok 0, unknown 0.5, then the non-OK `SEVERITY`. */
export function rank(s: State): number {
  return s === 'ok' ? 0 : s === 'unknown' ? 0.5 : SEVERITY[s];
}

/** A row's worst state over its state columns; null without thresholds. */
export function rowWorst(m: Pick<TableModel, 'states'>, row: number): State | null {
  let best: State | null = null;
  for (const a of m.states.values()) {
    const s = stateOfCode(a[row] ?? STATE_NONE);
    if (s !== null && (best === null || rank(s) > rank(best))) best = s;
  }
  return best;
}

/** The field of `id`, if any. */
export function fieldOf(m: Pick<TableModel, 'fields'>, id: string): TableField | undefined {
  return m.fields.find((f) => f.id === id);
}

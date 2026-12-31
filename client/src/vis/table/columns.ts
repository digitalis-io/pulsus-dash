/**
 * A table's columns as fields (board spec v36, the table-fields version, #888; T22-024, T22-025, T28-001,
 * T28-002): what the overrides of `vis.fields` match, and the model with each column's own header and
 * format. The ids stay, so stored columns, sorts, filters and links hold under any name. Pure.
 */
import type { PanelVis } from '../../api/types';
import type { QueryRef } from '../../boards/panelQueries';
import { seriesName } from '../../data/frames';
import type { FieldMapping } from '../../engine/api';
import { fieldFormatOf, resolveFields, type FieldInfo } from '../fields';
import { mappingAt } from '../mappings';
import { lookOf } from '../mappedLooks';
import {
  lookCode,
  STATE_NONE,
  stateCode,
  stateOfCode,
  statesOf,
  worstState,
  type TableField,
  type TableModel,
} from './model';
import { stepsInForce, type Thresholds } from '../thresholds';
import { textLooks } from './textMappings';

/** One query of the table, and whether the planner rated it (T22-017). */
export interface ColumnSource {
  readonly ref: QueryRef;
  readonly rateApplied: boolean;
}

/**
 * The query of a number column: its own, or the table's only one. A column that several queries fill
 * (their rows one after another) has none, and is rated when one of them was.
 */
function sourceOf(f: TableField, refs: readonly ColumnSource[]): FieldInfo['source'] {
  if (f.type !== 'number') return { ref: null, rateApplied: false };
  const own = f.ref === null && refs.length === 1 ? refs[0] : refs.find((r) => r.ref === f.ref);
  return own ?? { ref: null, rateApplied: refs.some((r) => r.rateApplied) };
}

/** The columns of `m` as the matchers read them: by built-in header and id, and by label text over time. */
export function columnInfos(
  m: Pick<TableModel, 'fields'>,
  refs: readonly ColumnSource[],
): readonly FieldInfo[] {
  return m.fields.map((f): FieldInfo => {
    return {
      key: f.id,
      shownName: f.name,
      labelText: f.labels === undefined ? f.id : seriesName(f.labels),
      labels: f.labels ?? {},
      type: f.type === 'json' ? 'string' : f.type,
      source: sourceOf(f, refs),
    };
  });
}

type Mapped = Pick<TableModel, 'states' | 'looks' | 'texts' | 'coverage'>;
/** The latest cells of a model's rows: the same ones while the mappings and thresholds are, so that the table worker keeps its model. */
const mappedCells = new WeakMap<TableModel, { readonly key: string; readonly cells: Mapped }>();

/** The states' codes, and one more for none. */
const STATE_CODES = 6;

/** By a text's code, where a cell of the column has it, the place in `list` of the mapping that takes it. */
function textsOf(
  m: TableModel,
  codes: Uint32Array,
  list: readonly FieldMapping[],
): readonly number[] {
  const seen = new Uint8Array(m.dict.length);
  for (const c of codes) seen[c] = 1;
  const used = m.dict.flatMap((text, code) => (seen[code] === 1 ? [{ text, code }] : []));
  const out: number[] = new Array<number>(m.dict.length).fill(-1);
  textLooks(
    used.map((x) => x.text),
    list,
  ).forEach((x, i) => {
    if (x !== null) out[used[i]?.code ?? 0] = list.indexOf(x);
  });
  return out;
}

/**
 * The states, colours and texts of the cells of `m`: a column's states by its own thresholds, `own` by field id
 * (T28-003), then what the value mappings of `lists` make of them (T28-005): a number by itself, a text once however many
 * rows have it. A time is no value to map.
 */
function mapCells(
  m: TableModel,
  lists: ReadonlyMap<string, readonly FieldMapping[]>,
  own: ReadonlyMap<string, Thresholds>,
): Mapped {
  const key = JSON.stringify([[...lists], [...own]]);
  const kept = mappedCells.get(m);
  if (kept?.key === key) return kept.cells;
  const states = new Map(m.states);
  const looks = new Map<string, Uint8Array>();
  const texts = new Map<string, readonly (string | undefined)[]>();
  for (const [id, th] of own) states.set(id, statesOf(m.num.get(id) ?? new Float64Array(0), th));
  for (const [id, list] of lists) {
    const was = states.get(id);
    const codes = m.str.get(id);
    const values = m.num.get(id) ?? new Float64Array(0);
    // Each text of the column by its code: the mapping that takes it.
    const taken = codes === undefined ? null : textsOf(m, codes, list);
    if (taken !== null)
      texts.set(
        id,
        taken.map((i) => list[i]?.text),
      );
    // What each mapping makes of each state there may have been, asked once: the look's code (0: nothing) and
    // the state's, at the mapping's place × STATE_CODES + the state there was.
    const lookBy = new Uint8Array(list.length * STATE_CODES);
    const stateBy = new Uint8Array(lookBy.length);
    list.forEach((x, i) => {
      for (let code = 0; code < STATE_CODES; code++) {
        const own = lookOf(x, stateOfCode(code));
        if (own === null) continue;
        lookBy[i * STATE_CODES + code] = lookCode(own.colourIndex);
        stateBy[i * STATE_CODES + code] = own.state === null ? STATE_NONE : stateCode(own.state);
      }
    });
    const next = was?.slice() ?? new Uint8Array(m.n).fill(STATE_NONE);
    const look = new Uint8Array(m.n);
    let any = false;
    for (let r = 0; r < m.n; r++) {
      const at =
        codes === undefined || taken === null
          ? mappingAt(values[r] ?? NaN, list)
          : (taken[codes[r] ?? 0] ?? -1);
      if (at < 0) continue;
      const by = at * STATE_CODES + Math.min(next[r] ?? STATE_NONE, STATE_CODES - 1);
      const own = lookBy[by] ?? 0;
      if (own === 0) continue;
      any = true;
      next[r] = stateBy[by] ?? STATE_NONE;
      look[r] = own;
    }
    if (!any) continue;
    states.set(id, next);
    looks.set(id, look);
  }
  const coverage = { ...m.coverage, worstState: worstState(states) };
  const cells = { states, looks, texts, coverage };
  mappedCells.set(m, { key, cells });
  return cells;
}

/** `m` with each column's header and format from the panel's unit and `vis.fields`, its states by its own thresholds and what its mappings show. */
export function withFormats(
  m: TableModel,
  vis: Pick<PanelVis, 'kind' | 'unit' | 'fields'>,
  refs: readonly ColumnSource[],
): TableModel {
  const resolved = resolveFields(vis, 'table', columnInfos(m, refs));
  const lists = new Map<string, readonly FieldMapping[]>();
  const own = new Map<string, Thresholds>();
  const fields = m.fields.map((f, i): TableField => {
    const r = resolved[i];
    if (r === undefined) return f;
    if (r.mappings !== undefined && f.type !== 'time') lists.set(f.id, r.mappings);
    const steps = f.type === 'number' && r.thresholds !== undefined ? stepsInForce(vis, r) : null;
    if (steps !== null) own.set(f.id, steps);
    return {
      ...f,
      // A name of labels that the column doesn't have can come out empty: the built-in one stays.
      header: r.displayName.trim() === '' ? f.name : r.displayName,
      unit: f.type === 'number' ? r.unit : null,
      format: { ...fieldFormatOf(r), date: r.date ?? null },
      ...(steps === null ? {} : { judged: true as const }),
    };
  });
  return { ...m, fields, ...(lists.size + own.size === 0 ? {} : mapCells(m, lists, own)) };
}

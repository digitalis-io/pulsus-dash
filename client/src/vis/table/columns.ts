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
import { mappingOf } from '../mappings';
import { lookOf } from '../mappedLooks';
import {
  lookCode,
  STATE_NONE,
  stateCode,
  stateOfCode,
  worstState,
  type TableField,
  type TableModel,
} from './model';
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
/** The latest cells of a model's rows: the same ones while the mappings are, so that the table worker keeps its model. */
const mappedCells = new WeakMap<TableModel, { readonly key: string; readonly cells: Mapped }>();

/**
 * The states, colours and texts that the value mappings of `lists`, by field id, give the cells of `m` (T28-005): a
 * number by itself, a text once however many rows have it. A time is no value to map.
 */
function mapCells(m: TableModel, lists: ReadonlyMap<string, readonly FieldMapping[]>): Mapped {
  const key = JSON.stringify([...lists]);
  const kept = mappedCells.get(m);
  if (kept?.key === key) return kept.cells;
  const states = new Map(m.states);
  const looks = new Map<string, Uint8Array>();
  const texts = new Map<string, readonly (string | undefined)[]>();
  for (const [id, list] of lists) {
    const was = m.states.get(id);
    const codes = m.str.get(id);
    const values = m.num.get(id);
    let taken: readonly (FieldMapping | null)[] = [];
    if (codes !== undefined) {
      const used = [...new Set(codes)];
      const by: (FieldMapping | null)[] = [];
      textLooks(
        used.map((c) => m.dict[c] ?? ''),
        list,
      ).forEach((x, i) => (by[used[i] ?? 0] = x));
      taken = by;
      texts.set(
        id,
        by.map((x) => x?.text),
      );
    }
    let next: Uint8Array | null = null;
    const look = new Uint8Array(m.n);
    for (let r = 0; r < m.n; r++) {
      const mapping =
        codes === undefined ? mappingOf(values?.[r] ?? NaN, list) : (taken[codes[r] ?? 0] ?? null);
      const own = lookOf(mapping, stateOfCode(was?.[r] ?? STATE_NONE));
      if (own === null) continue;
      next ??= was?.slice() ?? new Uint8Array(m.n).fill(STATE_NONE);
      next[r] = own.state === null ? STATE_NONE : stateCode(own.state);
      look[r] = lookCode(own.colourIndex);
    }
    if (next === null) continue;
    states.set(id, next);
    looks.set(id, look);
  }
  const coverage = { ...m.coverage, worstState: worstState(states) };
  const cells = { states, looks, texts, coverage };
  mappedCells.set(m, { key, cells });
  return cells;
}

/** `m` with each column's header and format from the panel's unit and `vis.fields`, and what its mappings show. */
export function withFormats(
  m: TableModel,
  vis: Pick<PanelVis, 'kind' | 'unit' | 'fields'>,
  refs: readonly ColumnSource[],
): TableModel {
  const resolved = resolveFields(vis, 'table', columnInfos(m, refs));
  const lists = new Map<string, readonly FieldMapping[]>();
  const fields = m.fields.map((f, i): TableField => {
    const r = resolved[i];
    if (r === undefined) return f;
    if (r.mappings !== undefined && f.type !== 'time') lists.set(f.id, r.mappings);
    return {
      ...f,
      // A name of labels that the column doesn't have can come out empty: the built-in one stays.
      header: r.displayName.trim() === '' ? f.name : r.displayName,
      unit: f.type === 'number' ? r.unit : null,
      format: { ...fieldFormatOf(r), date: r.date ?? null },
    };
  });
  return { ...m, fields, ...(lists.size === 0 ? {} : mapCells(m, lists)) };
}

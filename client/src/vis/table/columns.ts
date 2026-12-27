/**
 * A table's columns as fields (board spec v36, the table-fields version, #888; T22-024, T22-025, T28-001,
 * T28-002): what the overrides of `vis.fields` match, and the model with each column's own header and
 * format. The ids stay, so stored columns, sorts, filters and links hold under any name. Pure.
 */
import type { PanelVis } from '../../api/types';
import type { QueryRef } from '../../boards/panelQueries';
import { seriesName } from '../../data/frames';
import { fieldFormatOf, resolveFields, type FieldInfo } from '../fields';
import type { TableField, TableModel } from './model';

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
    const labelText = f.labels === undefined ? f.id : seriesName(f.labels);
    return {
      key: f.id,
      shownName: f.name,
      labelText,
      labels: f.labels ?? {},
      type: f.type === 'json' ? 'string' : f.type,
      source: sourceOf(f, refs),
      aliases: labelText === f.id ? [f.id] : [f.id, labelText],
    };
  });
}

/** `m` with each column's header and format from the panel's unit and `vis.fields`. */
export function withFormats(
  m: TableModel,
  vis: Pick<PanelVis, 'kind' | 'unit' | 'fields'>,
  refs: readonly ColumnSource[],
): TableModel {
  const resolved = resolveFields(vis, 'table', columnInfos(m, refs));
  const fields = m.fields.map((f, i): TableField => {
    const r = resolved[i];
    if (r === undefined) return f;
    return {
      ...f,
      // A name of labels that the column doesn't have can come out empty: the built-in one stays.
      header: r.displayName.trim() === '' ? f.name : r.displayName,
      unit: f.type === 'number' ? r.unit : null,
      format: { ...fieldFormatOf(r), date: r.date ?? null },
    };
  });
  return { ...m, fields };
}

/**
 * unit:mapping-rows (#423; T28-005, T28 §4.2): the rows of the mappings editor and the list they store. The last row
 * waits for a mapping, a row that isn't valid keeps the last one that was, and what a newer version wrote is kept.
 */
import { describe, expect, it } from 'vitest';
import type { FieldMapping } from '../api/types';
import { isNewer } from './fieldsEditor';
import {
  editRow,
  listOf,
  moveRow,
  reconcileRows,
  rowIssue,
  rowsOf,
  withEmpty,
  type MappingRow,
} from './mappingRows';

const DOWN: FieldMapping = {
  match: { kind: 'value', value: 0 },
  text: 'DOWN',
  colour: { role: 'state', state: 'failing' },
};
const UP: FieldMapping = { match: { kind: 'value', value: 1 }, text: 'UP' };
const at = (rows: readonly MappingRow[], i: number): MappingRow => rows[i] as MappingRow;

describe('unit:mapping-rows', () => {
  it('there and back, with one empty row after them', () => {
    const rows = rowsOf([DOWN, UP]);
    expect(rows.map((r) => [r.when, r.show])).toEqual([
      ['0', 'DOWN'],
      ['1', 'UP'],
      ['', ''],
    ]);
    expect(listOf(rows)).toEqual([DOWN, UP]);
    expect(listOf(rowsOf(undefined))).toEqual([]);
  });

  it('a row stores with its first valid When and text or colour, and another one follows', () => {
    const empty = at(rowsOf([]), 0);
    const when = editRow(empty, { when: '0' }, false);
    expect(when.stored).toBeNull();
    expect(editRow(when, { show: 'DOWN' }, false).stored).toEqual({
      match: { kind: 'value', value: 0 },
      text: 'DOWN',
    });
    expect(editRow(when, { show: '  ' }, false).stored).toBeNull();
    const coloured = editRow(when, { colour: { role: 'state', state: 'ok' } }, false);
    expect(coloured.stored).toEqual({
      match: { kind: 'value', value: 0 },
      colour: { role: 'state', state: 'ok' },
    });
    expect(withEmpty([coloured])).toHaveLength(2);
    expect(withEmpty([when])).toEqual([when]);
  });

  it('what isn’t valid keeps the last that was, and says why', () => {
    const row = at(rowsOf([DOWN]), 0);
    const bad = editRow(row, { when: '80%' }, false);
    expect(bad.stored).toEqual(DOWN);
    expect(rowIssue(bad, false)).toBe('when');
    expect(editRow(bad, { when: '80' }, false).stored?.match).toEqual({ kind: 'value', value: 80 });
    // Without a text its colour is left; without both the last text is.
    expect(editRow(row, { show: '' }, false).stored).not.toHaveProperty('text');
    const none = editRow(at(rowsOf([UP]), 0), { show: '' }, false);
    expect(none.stored).toEqual(UP);
    expect(rowIssue(none, false)).toBe('nothing');
    const long = editRow(row, { show: 'x'.repeat(65) }, false);
    expect(long.stored).toEqual(DOWN);
    expect(rowIssue(long, false)).toBe('long');
    expect(rowIssue(row, false)).toBeNull();
  });

  it('an empty row has nothing to say; one with a text alone lacks its When', () => {
    const empty = at(rowsOf([]), 0);
    expect(rowIssue(empty, false)).toBeNull();
    expect(rowIssue(editRow(empty, { show: 'DOWN' }, false), false)).toBe('when');
    expect(rowIssue(editRow(empty, { when: '0' }, false), false)).toBe('nothing');
  });

  it('a text mapping on a panel without texts is kept and named', () => {
    const row = at(rowsOf([{ match: { kind: 'text', text: 'up' }, text: 'UP' }]), 0);
    expect(rowIssue(row, false)).toBe('texts');
    expect(rowIssue(row, true)).toBeNull();
    expect(editRow(row, { show: 'Up' }, false).stored).toEqual({
      match: { kind: 'text', text: 'up' },
      text: 'Up',
    });
  });

  it('what only a newer version knows is kept', () => {
    const newer = { match: { kind: 'glob', glob: 'a*' }, text: 'A' } as unknown as FieldMapping;
    const icon = { ...DOWN, icon: 'bolt' } as FieldMapping;
    const rows = rowsOf([newer, icon]);
    expect(isNewer(newer)).toBe(true);
    expect(isNewer(icon)).toBe(false);
    expect(editRow(at(rows, 0), { when: '1' }, false).stored).toBe(newer);
    expect(editRow(at(rows, 1), { show: 'OFF' }, false).stored).toEqual({ ...icon, text: 'OFF' });
  });

  it('moves among the rows that store something', () => {
    const rows = rowsOf([DOWN, UP]);
    expect(listOf(moveRow(rows, 0, 1))).toEqual([UP, DOWN]);
    expect(moveRow(rows, 0, -1)).toBe(rows);
    expect(moveRow(rows, 1, 1)).toBe(rows);
  });

  it('at 32 there is no empty row', () => {
    const rows = rowsOf(
      Array.from({ length: 32 }, (_, i) => ({ ...UP, match: { kind: 'value', value: i } })),
    );
    expect(rows).toHaveLength(32);
  });

  it('a change from outside replaces them, and keeps what waits', () => {
    const rows = rowsOf([DOWN]);
    expect(reconcileRows(rows, [DOWN])).toBe(rows);
    const typed = [at(rows, 0), editRow(at(rows, 1), { when: '7' }, false)];
    const next = reconcileRows(typed, [UP]);
    expect(next.map((r) => r.when)).toEqual(['1', '7']);
  });
});

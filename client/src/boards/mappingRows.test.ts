/**
 * unit:mapping-rows (#423; T28-005, T28 §4.2): the rows of the mappings editor and the list they store. The last row
 * waits for a mapping, a row that isn't valid keeps the last one that was, and what a newer version wrote is kept.
 */
import { describe, expect, it } from 'vitest';
import type { FieldMapping } from '../api/types';
import { isNewer } from './fieldsEditor';
import {
  copyRow,
  editRow,
  isDraftRow,
  listOf,
  moveRow,
  reconcileRows,
  rowIssue,
  rowsOf,
  settleRows,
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
    const when = editRow(empty, { when: '0' }, 'numbers');
    expect(when.stored).toBeNull();
    expect(editRow(when, { show: 'DOWN' }, 'numbers').stored).toEqual({
      match: { kind: 'value', value: 0 },
      text: 'DOWN',
    });
    expect(editRow(when, { show: '  ' }, 'numbers').stored).toBeNull();
    const coloured = editRow(when, { colour: { role: 'state', state: 'ok' } }, 'numbers');
    expect(coloured.stored).toEqual({
      match: { kind: 'value', value: 0 },
      colour: { role: 'state', state: 'ok' },
    });
    expect(withEmpty([coloured])).toHaveLength(2);
    expect(withEmpty([when])).toEqual([when]);
  });

  it('what isn’t valid keeps the last that was, and says why', () => {
    const row = at(rowsOf([DOWN]), 0);
    const bad = editRow(row, { when: '80%' }, 'numbers');
    expect(bad.stored).toEqual(DOWN);
    expect(rowIssue(bad, 'numbers')).toBe('when');
    expect(editRow(bad, { when: '80' }, 'numbers').stored?.match).toEqual({
      kind: 'value',
      value: 80,
    });
    // Without a text its colour is left; without both the last text is.
    expect(editRow(row, { show: '' }, 'numbers').stored).not.toHaveProperty('text');
    const none = editRow(at(rowsOf([UP]), 0), { show: '' }, 'numbers');
    expect(none.stored).toEqual(UP);
    expect(rowIssue(none, 'numbers')).toBe('nothing');
    const long = editRow(row, { show: 'x'.repeat(65) }, 'numbers');
    expect(long.stored).toEqual(DOWN);
    expect(rowIssue(long, 'numbers')).toBe('long');
    expect(rowIssue(row, 'numbers')).toBeNull();
  });

  it('an empty row has nothing to say; one with a text alone lacks its When', () => {
    const empty = at(rowsOf([]), 0);
    expect(rowIssue(empty, 'numbers')).toBeNull();
    expect(rowIssue(editRow(empty, { show: 'DOWN' }, 'numbers'), 'numbers')).toBe('when');
    expect(rowIssue(editRow(empty, { when: '0' }, 'numbers'), 'numbers')).toBe('nothing');
  });

  it('a text mapping on a panel without texts is kept and named', () => {
    const row = at(rowsOf([{ match: { kind: 'text', text: 'up' }, text: 'UP' }]), 0);
    expect(rowIssue(row, 'numbers')).toBe('texts');
    expect(rowIssue(row, 'both')).toBeNull();
    expect(editRow(row, { show: 'Up' }, 'numbers').stored).toEqual({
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
    expect(editRow(at(rows, 0), { when: '1' }, 'numbers').stored).toBe(newer);
    expect(editRow(at(rows, 1), { show: 'OFF' }, 'numbers').stored).toEqual({
      ...icon,
      text: 'OFF',
    });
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

  it('never more than 32: the waiting row goes, or stays unstored with what is typed in it', () => {
    const many = Array.from({ length: 31 }, (_, i) => ({
      ...UP,
      match: { kind: 'value' as const, value: i },
    }));
    const rows = rowsOf(many);
    expect(rows).toHaveLength(32);
    // Another one before the empty row: it goes.
    const copy = copyRow(at(rows, 0));
    expect(withEmpty([copy, ...rows])).toHaveLength(32);
    // With something in it, it stays, and stores nothing.
    const typed = editRow(at(rows, 31), { when: '99' }, 'numbers');
    const full = withEmpty([copy, ...rows.slice(0, 31), typed]);
    expect(full).toHaveLength(33);
    const filled = settleRows(
      full.map((r) => (r.id === typed.id ? editRow(r, { show: 'x' }, 'numbers') : r)),
      'numbers',
    );
    expect(listOf(filled)).toHaveLength(32);
    expect(at(filled, 32)).toMatchObject({ when: '99', show: 'x', stored: null });
    // Once there is room, it is a mapping.
    const room = settleRows(filled.slice(1), 'numbers');
    expect(listOf(room).at(-1)).toEqual({ match: { kind: 'value', value: 99 }, text: 'x' });
  });

  it('a stored range in a column of texts is kept, and named', () => {
    const row = at(rowsOf([{ match: { kind: 'range', gte: 500 }, text: 'x' }]), 0);
    expect(rowIssue(row, 'texts')).toBe('ranges');
    expect(rowIssue(row, 'both')).toBeNull();
    expect(editRow(row, { show: 'y' }, 'texts').stored?.text).toBe('y');
  });

  it('what is typed and not stored is a draft; an empty row is none', () => {
    const rows = rowsOf([DOWN]);
    expect(rows.some((r) => isDraftRow(r, 'numbers'))).toBe(false);
    expect(isDraftRow(editRow(at(rows, 1), { when: '7' }, 'numbers'), 'numbers')).toBe(true);
    expect(isDraftRow(editRow(at(rows, 1), { show: 'x' }, 'numbers'), 'numbers')).toBe(true);
    expect(isDraftRow(editRow(at(rows, 0), { when: '80%' }, 'numbers'), 'numbers')).toBe(true);
    const texts = at(rowsOf([{ match: { kind: 'text', text: 'up' }, text: 'UP' }]), 0);
    expect(isDraftRow(texts, 'numbers')).toBe(false);
  });

  it('a change from outside replaces them, and keeps what waits', () => {
    const rows = rowsOf([DOWN]);
    expect(reconcileRows(rows, [DOWN])).toBe(rows);
    const typed = [at(rows, 0), editRow(at(rows, 1), { when: '7' }, 'numbers')];
    const next = reconcileRows(typed, [UP]);
    expect(next.map((r) => r.when)).toEqual(['1', '7']);
  });

  it.each([
    ['abc', 'numbers'],
    ['>= 500', 'texts'],
  ] as const)(
    '%s waits refused while the list changes from outside: it stays so',
    (when, holds) => {
      const rows = rowsOf([DOWN]);
      const waits = editRow(at(rows, 1), { when, show: 'lost' }, holds);
      expect(waits.stored).toBeNull();
      const next = reconcileRows([at(rows, 0), waits], [UP]);
      expect(at(next, 1)).toBe(waits);
      expect(isDraftRow(at(next, 1), holds)).toBe(true);
      expect(listOf(next)).toEqual([UP]);
      // Nor by an edit of another row.
      expect(listOf(settleRows(next, holds))).toEqual([UP]);
    },
  );

  it('a valid row that waits at the limit isn’t stored by a list that gets shorter, but by the next edit', () => {
    const many = Array.from({ length: 32 }, (_, i) => ({
      ...UP,
      match: { kind: 'value' as const, value: i },
    }));
    const waits = {
      ...editRow(at(rowsOf([]), 0), { when: '99', show: 'x' }, 'numbers'),
      stored: null,
    };
    const next = reconcileRows([...rowsOf(many), waits], many.slice(1));
    expect(next.at(-1)).toBe(waits);
    expect(isDraftRow(waits, 'numbers')).toBe(true);
    expect(listOf(settleRows(next, 'numbers'))).toHaveLength(32);
  });

  it('a stored row whose new text is refused keeps it while another one changes', () => {
    const rows = rowsOf([DOWN, UP]);
    const bad = editRow(at(rows, 0), { when: '80%' }, 'numbers');
    const next = reconcileRows([bad, ...rows.slice(1)], [DOWN, { ...UP, text: 'ON' }]);
    expect(at(next, 0)).toBe(bad);
    expect(at(next, 1).show).toBe('ON');
  });
});

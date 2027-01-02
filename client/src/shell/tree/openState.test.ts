/** `unit:board-tree-open-state` and the state half of `unit:board-tree-current` (#877, plan §4.5). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardTree } from '../../api/types';
import { readTreeMemory, TREE_KEY, writeTreeMemory } from '../boardsNavState';
import { buildModel } from './model';
import { TREE_VIEW_KEY, TreeView } from './openState';

const TREE: BoardTree = {
  folders: [
    { uid: 'a', title: 'A', parent: 'root' },
    { uid: 'b', title: 'B', parent: 'a' },
    { uid: 'c', title: 'C', parent: 'root' },
  ],
  boards: [
    { uid: 'deep', title: 'Deep', folder: 'b' },
    { uid: 'other', title: 'Other', folder: 'c' },
    { uid: 'top', title: 'Top', folder: 'root' },
  ],
  truncated: false,
};
const model = buildModel(TREE);
const view = () => new TreeView(localStorage, sessionStorage);
/** Settles, and answers with the row to scroll to, as the tree does. */
const settle = (v: TreeView, ...p: Parameters<TreeView['settle']>): string | null => {
  v.settle(...p);
  const { due } = v;
  if (due !== null) v.scrolled();
  return due;
};
const stored = () => readTreeMemory(localStorage).folders;

beforeEach(() => {
  sessionStorage.clear();
});

describe('unit:board-tree-open-state', () => {
  it('a first visit, and broken or blocked storage: open, no folder', () => {
    const first = { open: true, folders: [], areas: {}, rows: null, height: null };
    expect(readTreeMemory(localStorage)).toEqual(first);
    for (const bad of ['{', '3', 'null', '{"open":1,"folders":"x","rows":"y","height":-4}']) {
      localStorage.setItem(TREE_KEY, bad);
      expect(readTreeMemory(localStorage)).toEqual(first);
    }
    expect(readTreeMemory(null)).toEqual(first);
  });

  it('what the user opened comes back; a change of one part keeps the others', () => {
    writeTreeMemory(localStorage, { open: false, height: 300 });
    const v = view();
    v.settle(model, null, true);
    v.setOpen(['a'], true);
    expect(readTreeMemory(localStorage)).toEqual({
      open: false,
      folders: ['a'],
      areas: {},
      rows: 6,
      height: 300,
    });
    expect(view().isOpen('a')).toBe(true);
    v.setOpen(['a'], false);
    expect(stored()).toEqual([]);
  });

  it('a folder that is gone is forgotten', () => {
    writeTreeMemory(localStorage, { folders: ['a', 'gone'] });
    view().settle(model, null, true);
    expect(stored()).toEqual(['a']);
  });
});

describe('unit:board-tree-current (state)', () => {
  it('another board opens its folders, for this session only', () => {
    const v = view();
    expect(settle(v, model, 'deep', true)).toBe('b:deep');
    expect([v.marked, v.soft]).toEqual(['b:deep', null]);
    expect(stored()).toEqual([]);
    expect(sessionStorage.getItem(TREE_VIEW_KEY)).toContain('"revealed":["a","b"]');
    // On to another: the first one's folders stay open.
    expect(settle(v, model, 'other', true)).toBe('b:other');
    expect(v.isOpen('b')).toBe(true);
  });

  it('a refetch and a reload open nothing the user closed', () => {
    const v = view();
    settle(v, model, 'deep', true);
    v.setOpen(['a'], false);
    expect([v.marked, v.soft]).toEqual([null, 'f:a']);
    expect(settle(v, buildModel(TREE), 'deep', true)).toBeNull();
    expect(v.isOpen('a')).toBe(false);
    const reloaded = view();
    expect(settle(reloaded, model, 'deep', true)).toBeNull();
    expect([reloaded.marked, reloaded.soft]).toEqual([null, 'f:a']);
  });

  it('waits for the row of a board just created, and for the tree of a first load', () => {
    const v = view();
    expect(settle(v, buildModel({ ...TREE, boards: [] }), 'deep', true)).toBeNull();
    expect(settle(v, model, 'deep', true)).toBe('b:deep');
  });

  it('is dropped when the user goes elsewhere first', () => {
    const v = view();
    v.settle(buildModel({ ...TREE, boards: [] }), 'deep', true);
    expect(settle(v, model, null, true)).toBeNull();
    expect(v.isOpen('a')).toBe(false);
    // Also when its row is still to be drawn; a refetch keeps it.
    v.settle(model, 'deep', true);
    v.settle(buildModel(TREE), 'deep', true);
    expect(v.due).toBe('b:deep');
    v.settle(model, null, true);
    expect(v.due).toBeNull();
  });

  it('closed Boards stays closed; opening it shows the board once', () => {
    const v = view();
    expect(settle(v, model, 'deep', false)).toBeNull();
    expect(v.isOpen('a')).toBe(false);
    expect(settle(v, model, 'deep', true)).toBe('b:deep');
    v.setOpen(['a'], false);
    v.settle(model, 'deep', false);
    expect(settle(v, model, 'deep', true)).toBeNull();
  });

  it('the lit way leads from each open folder to the board', () => {
    const v = view();
    v.settle(model, 'deep', true);
    expect([v.wayFrom('f:a'), v.wayFrom('f:b'), v.wayFrom('f:c')]).toEqual(['f:b', 'b:deep', null]);
  });

  it('the tab stop follows the folder that hides its row', () => {
    const v = view();
    v.settle(model, 'deep', true);
    expect(v.active).toBe('b:deep');
    v.setOpen(['a'], false);
    expect(v.active).toBe('f:a');
  });
});

describe('unit:board-tree-row-listeners', () => {
  /** Which rows are told of what `act` does. */
  const told = (v: TreeView, act: () => void): string[] => {
    const rows = ['f:a', 'f:b', 'f:c', 'b:deep', 'b:other', 'b:top'];
    const calls = rows.map((key) => ({ key, call: vi.fn() }));
    const ends = calls.map(({ key, call }) => v.subscribeRow(key, call));
    act();
    for (const end of ends) end();
    for (const { call } of calls) expect(call.mock.calls.length).toBeLessThanOrEqual(1);
    return calls.filter(({ call }) => call.mock.calls.length > 0).map(({ key }) => key);
  };

  it('only the rows that a change touches are told', () => {
    const v = view();
    v.settle(model, null, true);
    v.setActive('f:a');
    expect(
      told(v, () => {
        v.setActive('b:top');
      }),
    ).toEqual(['f:a', 'b:top']);
    expect(
      told(v, () => {
        v.setOpen(['c'], true);
      }),
    ).toEqual(['f:c']);
    // The folders open and lead to the board, which has the mark and the tab stop.
    expect(
      told(v, () => {
        v.settle(model, 'deep', true);
      }),
    ).toEqual(['f:a', 'f:b', 'b:deep', 'b:top']);
    expect(
      told(v, () => {
        v.settle(buildModel(TREE), 'deep', true);
      }),
    ).toEqual([]);
    expect(
      told(v, () => {
        v.setOpen(['a'], false);
      }),
    ).toEqual(['f:a', 'f:b', 'b:deep']);
  });

  it('a row that is gone is not told; the whole tree is, once a change', () => {
    const v = view();
    v.settle(model, null, true);
    const [gone, all] = [vi.fn(), vi.fn()];
    v.subscribeRow('f:c', gone)();
    v.subscribe(all);
    v.setOpen(['c'], true);
    expect(gone).not.toHaveBeenCalled();
    expect(all).toHaveBeenCalledTimes(1);
  });
});

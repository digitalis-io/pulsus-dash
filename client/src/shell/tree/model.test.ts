/** `unit:board-tree-model` (#877, plan §4.1, §4.5). */
import { describe, expect, it } from 'vitest';
import type { BoardTree } from '../../api/types';
import {
  allFolders,
  buildModel,
  moveBlock,
  pathText,
  visibleNodes,
  type TreeModel,
  type TreeNode,
} from './model';

const tree = (
  folders: [string, string, string][],
  boards: [string, string, string][] = [],
): BoardTree => ({
  folders: folders.map(([uid, title, parent]) => ({ uid, title, parent })),
  boards: boards.map(([uid, title, folder]) => ({ uid, title, folder })),
  truncated: false,
});
const shape = (items: readonly TreeNode[]): unknown[] =>
  items.map((n) => (n.kind === 'folder' ? [n.title, shape(n.items)] : n.title));
const folder = (m: TreeModel, uid: string) => {
  const f = m.folders.get(uid);
  if (f === undefined) throw new Error(`no folder ${uid}`);
  return f;
};

const FIVE = tree(
  [
    ['a', 'A', 'root'],
    ['b', 'B', 'a'],
    ['c', 'C', 'b'],
    ['d', 'D', 'c'],
    ['e', 'E', 'd'],
    ['x', 'X', 'root'],
    ['y', 'Y', 'x'],
    ['b2', 'b', 'root'],
  ],
  [
    ['m', 'M', 'b'],
    ['n', 'N', 'root'],
  ],
);

describe('unit:board-tree-model', () => {
  it('nests, folders first, both in natural order ignoring case', () => {
    const m = buildModel(
      tree(
        [
          ['w10', 'web-10', 'root'],
          ['w2', 'Web-2', 'root'],
          ['in', 'inner', 'w2'],
        ],
        [
          ['b10', 'host 10', 'w2'],
          ['b2', 'Host 2', 'w2'],
          ['b9', 'Host 2', 'w2'],
          ['z', 'a board', 'root'],
        ],
      ),
    );
    expect(shape(m.areas[0].items)).toEqual([
      ['Web-2', [['inner', []], 'Host 2', 'Host 2', 'host 10']],
      ['web-10', []],
      'a board',
    ]);
    expect(folder(m, 'w2').items.map((n) => n.uid)).toEqual(['in', 'b2', 'b9', 'b10']);
  });

  it('a folder or board without its parent, or in a ring, is at the top level', () => {
    const m = buildModel(
      tree(
        [
          ['lost', 'Lost', 'gone'],
          ['p', 'P', 'q'],
          ['q', 'Q', 'p'],
        ],
        [['b', 'B', 'gone']],
      ),
    );
    expect(m.areas[0].items.map((n) => n.title)).toEqual(['Lost', 'P', 'Q', 'B']);
    expect(m.boards.get('b')?.parent).toBe(m.areas[0]);
    expect(m.areas[0]).toMatchObject({ kind: 'area', key: 'a:root', uid: 'root', level: 0 });
  });

  it('levels, paths and the rows that show', () => {
    const m = buildModel(FIVE);
    expect(folder(m, 'e').level).toBe(5);
    const board = m.boards.get('m');
    expect(board === undefined ? '' : pathText(board)).toBe('A / B / M');
    const open = new Set(['a', 'c']);
    expect(visibleNodes(m.areas[0].items, (u) => open.has(u)).map((n) => n.uid)).toEqual([
      'a',
      'b',
      'b2',
      'x',
      'n',
    ]);
    expect(allFolders(m.areas[0].items).map((f) => f.uid)).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
      'b2',
      'x',
      'y',
    ]);
  });

  it('where a folder and a board can move', () => {
    const m = buildModel(FIVE);
    const why = (what: TreeNode, to: string | null) =>
      moveBlock(what, to === null ? m.areas[0] : folder(m, to));
    expect(why(folder(m, 'x'), 'c')).toBeNull();
    expect(why(folder(m, 'x'), 'd')).toBe('tooDeep');
    expect(why(folder(m, 'x'), 'x')).toBe('itself');
    expect(why(folder(m, 'x'), 'y')).toBe('inside');
    expect(why(folder(m, 'x'), null)).toBe('here');
    expect(why(folder(m, 'b'), null)).toBe('nameTaken');
    const board = m.boards.get('m');
    if (board === undefined) throw new Error('no board');
    expect(why(board, 'b')).toBe('here');
    expect(why(board, 'e')).toBeNull();
    expect(why(board, null)).toBeNull();
  });
});

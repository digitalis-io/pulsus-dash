/** The filter of the board tree (#877 part 2): `unit:tree-filter`, what it finds. */
import { describe, expect, it } from 'vitest';
import type { BoardTree } from '../../api/types';
import { FOUND_MAX, findIn, fold, matchIn } from './filter';
import { buildModel, visibleRows, type TreeModel } from './model';
import { TreeView } from './openState';

const tree = (over: Partial<BoardTree> = {}): BoardTree => ({
  folders: [
    { uid: 'infra', title: 'Infra', parent: 'root' },
    { uid: 'kafka', title: 'Kafka', parent: 'infra' },
    { uid: 'shop', title: 'Shop', parent: 'root' },
    { uid: 'drafts', title: 'Drafts', parent: 'personal' },
  ],
  boards: [
    { uid: 'lag', title: 'Lag', folder: 'kafka' },
    { uid: 'topics', title: 'Topics', folder: 'kafka' },
    { uid: 'cafe', title: 'Café sales', folder: 'shop' },
    { uid: 'mine', title: 'Lag, my copy', folder: 'drafts' },
    { uid: 'over', title: 'Overview', folder: 'root' },
  ],
  truncated: false,
  ...over,
});
const find = (model: TreeModel, text: string) => {
  const found = findIn(model, fold(text));
  const view = TreeView.found(found.model, found.open);
  return { ...found, view, rows: view.visible().map((n) => n.title) };
};
const part = (title: string, text: string) => {
  const at = matchIn(title, fold(text));
  return at === null ? null : title.slice(...at);
};

describe('unit:tree-filter', () => {
  it('any part of a name, whatever its case and accents; the part that matched', () => {
    expect(part('Consumer lag', 'LAG')).toBe('lag');
    expect(part('Café sales', 'cafe')).toBe('Café');
    expect(part('Cafe\u0301 sales', 'café')).toBe('Cafe\u0301');
    expect(part('Größe', 'gros')).toBeNull();
    expect(part('Größe', 'gro')).toBe('Grö');
    expect(part('🚀 İstanbul', 'ist')).toBe('İst');
    expect(part('Overview', 'x')).toBeNull();
    expect(part('Overview', '')).toBeNull();
  });

  it('boards of closed folders and of both areas, in their open folders', () => {
    const found = find(buildModel(tree()), 'lag');
    expect(found.rows).toEqual([
      'Shared',
      'Infra',
      'Kafka',
      'Lag',
      'Personal',
      'Drafts',
      'Lag, my copy',
    ]);
    expect(found.count).toBe(2);
    expect(found.first).toBe('b:lag');
  });

  it('a folder that matches: closed, with all it holds, unless a match is in it', () => {
    const found = find(buildModel(tree()), 'kaf');
    expect(found.rows).toEqual(['Shared', 'Infra', 'Kafka', 'Personal']);
    found.view.setOpen(['kafka'], true);
    expect(found.view.visible().map((n) => n.title)).toEqual([
      'Shared',
      'Infra',
      'Kafka',
      'Lag',
      'Topics',
      'Personal',
    ]);
    const both = tree().boards.map((b) => (b.uid === 'lag' ? { ...b, title: 'Kafka lag' } : b));
    expect(find(buildModel(tree({ boards: both })), 'kaf').rows).toEqual([
      'Shared',
      'Infra',
      'Kafka',
      'Kafka lag',
      'Personal',
    ]);
  });

  it('which boards are there: matches, and all in a folder that matches', () => {
    const model = buildModel(tree());
    const held = (text: string) =>
      [...model.boards.values()].filter(findIn(model, fold(text)).holds).map((b) => b.uid);
    expect(held('kaf').sort()).toEqual(['lag', 'topics']);
    expect(held('lag').sort()).toEqual(['lag', 'mine']);
  });

  it('counts every match and draws at most so many of an area', () => {
    const boards = Array.from({ length: 700 }, (_, i) => ({
      uid: `b${String(i)}`,
      title: `Board ${String(i)}`,
      folder: i < 600 ? 'root' : 'personal',
    }));
    const found = find(buildModel(tree({ boards })), 'board');
    expect(found.count).toBe(700);
    expect(found.more).toBe(true);
    // Shared's many leave Personal its own.
    expect(found.rows).toHaveLength(2 * FOUND_MAX + 2);
    expect(find(buildModel(tree({ boards })), 'board 69').more).toBe(false);
  });

  it('leaves the tree as it is, and keeps nothing of what is opened in it', () => {
    localStorage.clear();
    const model = buildModel(tree());
    const own = new TreeView(localStorage, sessionStorage);
    own.settle(model, null, true);
    own.setOpen(['shop'], true);
    const before = localStorage.getItem('pulsus-dash.boardTree');
    find(model, 'lag').view.setOpen(['infra'], false);
    expect(localStorage.getItem('pulsus-dash.boardTree')).toBe(before);
    expect(visibleRows(model.shown, own.isOpen).map((n) => n.title)).toContain('Café sales');
  });
});

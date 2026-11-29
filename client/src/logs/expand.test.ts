// unit:log-stream-json (T26-007, #369): the pager's open rows: EXPAND_MAX, open containers by JSON
// Pointer, Show more pages and eviction.
import { describe, expect, it, vi } from 'vitest';
import { expandOf, ExpandState } from './expand';
import { EXPAND_MAX, TREE_PAGE } from './structured';

describe('unit:log-stream-json open state', () => {
  it('X1 opening and closing a row; the root is open, children closed', () => {
    const x = new ExpandState();
    expect(x.isOpen(3)).toBe(false);
    x.setRow(3, true);
    expect(x.isOpen(3)).toBe(true);
    expect([...(x.rowOf(3)?.open ?? [])]).toEqual(['']);
    x.setRow(3, false);
    expect(x.isOpen(3)).toBe(false);
    expect(x.rowOf(3)).toBeUndefined();
  });

  it('X2 the 51st open row closes the least recently opened', () => {
    const x = new ExpandState();
    const seen = vi.fn();
    x.subscribe(seen);
    for (let o = 0; o < EXPAND_MAX; o += 1) x.setRow(o, true);
    // Re-opening an open row does not make it recent.
    x.setRow(0, true);
    x.setRow(100, true);
    expect(x.isOpen(0)).toBe(false);
    expect(x.isOpen(1)).toBe(true);
    expect(x.isOpen(100)).toBe(true);
    expect(x.openCount).toBe(EXPAND_MAX);
    expect(seen).toHaveBeenLastCalledWith([100, 0]);
  });

  it('X3 containers open by pointer and Show more adds a page; state per row', () => {
    const x = new ExpandState();
    x.setRow(1, true);
    const v0 = x.version;
    x.toggleNode(1, '/b');
    expect(x.version).toBeGreaterThan(v0);
    expect(x.rowOf(1)?.open.has('/b')).toBe(true);
    x.toggleNode(1, '/b');
    expect(x.rowOf(1)?.open.has('/b')).toBe(false);
    x.showMore(1, '');
    expect(x.rowOf(1)?.shown.get('')).toBe(2 * TREE_PAGE);
    x.showMore(1, '');
    expect(x.rowOf(1)?.shown.get('')).toBe(3 * TREE_PAGE);
    // A node of a closed row does nothing.
    x.toggleNode(2, '/b');
    expect(x.isOpen(2)).toBe(false);
  });

  it('X4 an evicted row drops its state; re-fetched it is closed', () => {
    const x = new ExpandState();
    x.setRow(1, true);
    x.setRow(5, true);
    x.setRow(9, true);
    x.retain(4, 9);
    expect(x.isOpen(1)).toBe(false);
    expect(x.isOpen(5)).toBe(true);
    expect(x.isOpen(9)).toBe(false);
  });

  it('X5 one state per pager, shared by its lists', () => {
    const p = {};
    expect(expandOf(p)).toBe(expandOf(p));
    expect(expandOf({})).not.toBe(expandOf(p));
  });
});

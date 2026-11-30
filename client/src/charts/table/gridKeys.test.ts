import { describe, expect, it } from 'vitest';
import { gridKey, separatorKey, type GridDims } from './gridKeys';

const D: GridDims = { rows: 100, cols: 5, page: 10 };
const k = (
  key: string,
  mods: Partial<Record<'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey', boolean>> = {},
) => ({
  key,
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  ...mods,
});

describe('unit:table-keys (grid keys)', () => {
  it('arrows move the cell focus, clamped; the header is row -1', () => {
    expect(gridKey(k('ArrowDown'), { row: -1, col: 2 }, D)).toEqual({
      kind: 'move',
      to: { row: 0, col: 2 },
      extend: false,
    });
    expect(gridKey(k('ArrowUp'), { row: 0, col: 2 }, D)).toEqual({
      kind: 'move',
      to: { row: -1, col: 2 },
      extend: false,
    });
    expect(gridKey(k('ArrowUp'), { row: -1, col: 2 }, D)).toEqual({
      kind: 'move',
      to: { row: -1, col: 2 },
      extend: false,
    });
    expect(gridKey(k('ArrowRight'), { row: 3, col: 4 }, D)).toEqual({
      kind: 'move',
      to: { row: 3, col: 4 },
      extend: false,
    });
    expect(gridKey(k('ArrowLeft'), { row: 3, col: 1 }, D)).toEqual({
      kind: 'move',
      to: { row: 3, col: 0 },
      extend: false,
    });
    expect(gridKey(k('ArrowDown'), { row: 99, col: 0 }, D)).toEqual({
      kind: 'move',
      to: { row: 99, col: 0 },
      extend: false,
    });
  });

  it("Home/End go to the row's ends, Ctrl+Home/End to the grid's", () => {
    expect(gridKey(k('Home'), { row: 5, col: 3 }, D)).toEqual({
      kind: 'move',
      to: { row: 5, col: 0 },
      extend: false,
    });
    expect(gridKey(k('End'), { row: 5, col: 1 }, D)).toEqual({
      kind: 'move',
      to: { row: 5, col: 4 },
      extend: false,
    });
    expect(gridKey(k('Home', { ctrlKey: true }), { row: 5, col: 3 }, D)).toEqual({
      kind: 'move',
      to: { row: 0, col: 0 },
      extend: false,
    });
    expect(gridKey(k('End', { metaKey: true }), { row: 5, col: 1 }, D)).toEqual({
      kind: 'move',
      to: { row: 99, col: 4 },
      extend: false,
    });
  });

  it('PageUp/PageDown move a page', () => {
    expect(gridKey(k('PageDown'), { row: 5, col: 1 }, D)).toEqual({
      kind: 'move',
      to: { row: 15, col: 1 },
      extend: false,
    });
    expect(gridKey(k('PageUp'), { row: 5, col: 1 }, D)).toEqual({
      kind: 'move',
      to: { row: 0, col: 1 },
      extend: false,
    });
    expect(gridKey(k('PageDown'), { row: 95, col: 1 }, D)).toEqual({
      kind: 'move',
      to: { row: 99, col: 1 },
      extend: false,
    });
  });

  it('Enter picks a row; on a header it opens the menu', () => {
    expect(gridKey(k('Enter'), { row: 7, col: 2 }, D)).toEqual({ kind: 'pick', row: 7 });
    expect(gridKey(k(' '), { row: 7, col: 2 }, D)).toEqual({ kind: 'pick', row: 7 });
    expect(gridKey(k('Enter'), { row: -1, col: 2 }, D)).toEqual({ kind: 'menu', col: 2 });
  });

  it('Shift+↓/↑ extend a range of rows', () => {
    expect(gridKey(k('ArrowDown', { shiftKey: true }), { row: 7, col: 2 }, D)).toEqual({
      kind: 'move',
      to: { row: 8, col: 2 },
      extend: true,
    });
    expect(gridKey(k('ArrowUp', { shiftKey: true }), { row: 7, col: 2 }, D)).toEqual({
      kind: 'move',
      to: { row: 6, col: 2 },
      extend: true,
    });
  });

  it('Alt+Shift+←/→ on a header moves its column; not in the body', () => {
    expect(
      gridKey(k('ArrowRight', { altKey: true, shiftKey: true }), { row: -1, col: 2 }, D),
    ).toEqual({ kind: 'moveColumn', col: 2, by: 1 });
    expect(
      gridKey(k('ArrowLeft', { altKey: true, shiftKey: true }), { row: -1, col: 0 }, D),
    ).toBeNull();
    expect(
      gridKey(k('ArrowRight', { altKey: true, shiftKey: true }), { row: -1, col: 4 }, D),
    ).toBeNull();
    expect(
      gridKey(k('ArrowRight', { altKey: true, shiftKey: true }), { row: 3, col: 2 }, D),
    ).toBeNull();
  });

  it('an empty body keeps the focus on the header', () => {
    const empty = { rows: 0, cols: 3, page: 10 };
    expect(gridKey(k('ArrowDown'), { row: -1, col: 1 }, empty)).toEqual({
      kind: 'move',
      to: { row: -1, col: 1 },
      extend: false,
    });
    expect(gridKey(k('x'), { row: -1, col: 1 }, empty)).toBeNull();
  });

  it('the resize separator: ±8 px by arrow, ±32 with Shift, 48 to 800', () => {
    expect(separatorKey(k('ArrowRight'), 120)).toBe(128);
    expect(separatorKey(k('ArrowLeft'), 120)).toBe(112);
    expect(separatorKey(k('ArrowRight', { shiftKey: true }), 120)).toBe(152);
    expect(separatorKey(k('ArrowLeft', { shiftKey: true }), 60)).toBe(48);
    expect(separatorKey(k('ArrowRight', { shiftKey: true }), 790)).toBe(800);
    expect(separatorKey(k('Home'), 300)).toBe(48);
    expect(separatorKey(k('End'), 300)).toBe(800);
    expect(separatorKey(k('Enter'), 300)).toBeNull();
  });
});

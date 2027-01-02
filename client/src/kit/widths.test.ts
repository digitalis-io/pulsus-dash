/** `unit:widths`: the two widths of a column, as they are kept. The menu and the lists of the query pages keep theirs by it. */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  clampWidth,
  readWidth,
  shownWidth,
  switchedWidth,
  WIDTH_MAX,
  WIDTH_MIN,
  writeWidth,
} from './widths';

const KEY = 'width';
beforeEach(() => {
  localStorage.clear();
});

describe('unit:widths', () => {
  it('each key has its own, and a broken one is the usual width', () => {
    writeWidth(localStorage, KEY, { own: 300, fit: 420 });
    writeWidth(localStorage, 'other', { own: 200, fit: null });
    expect(readWidth(localStorage, KEY, 336)).toEqual({ own: 300, fit: 420 });
    expect(readWidth(localStorage, 'other', 336)).toEqual({ own: 200, fit: null });
    for (const broken of ['', '{', 'null', '7', '[]', '{"own":"300"}', '{"own":null}']) {
      localStorage.setItem(KEY, broken);
      expect(readWidth(localStorage, KEY, 336)).toEqual({ own: 336, fit: null });
    }
    localStorage.setItem(KEY, '{"own":1,"fit":9999}');
    expect(readWidth(localStorage, KEY, 336)).toEqual({ own: WIDTH_MIN, fit: WIDTH_MAX });
  });

  it('without a storage, or with one that is blocked, it is the usual width and nothing throws', () => {
    const fail = () => {
      throw new Error('blocked');
    };
    const blocked = { getItem: fail, setItem: fail } as unknown as Storage;
    for (const storage of [null, blocked]) {
      expect(() => {
        writeWidth(storage, KEY, { own: 300, fit: null });
      }).not.toThrow();
      expect(readWidth(storage, KEY, 336)).toEqual({ own: 336, fit: null });
    }
  });

  it('shows whole names while they are, and the switch always does something', () => {
    expect(shownWidth({ own: 300, fit: null })).toBe(300);
    expect(shownWidth({ own: 300, fit: 420 })).toBe(420);
    expect(switchedWidth({ own: 300, fit: null }, 420, 336)).toEqual({ own: 300, fit: 420 });
    expect(switchedWidth({ own: 300, fit: 420 }, 420, 336)).toEqual({ own: 300, fit: null });
    // Names that are whole already: back to the usual width from there.
    expect(switchedWidth({ own: 420, fit: null }, 420, 336)).toEqual({ own: 336, fit: 420 });
    expect(clampWidth(300.6)).toBe(301);
  });
});

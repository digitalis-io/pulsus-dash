/**
 * The browser's portable regex matcher (#421; T28-002, T28 §7): a Thompson program run by a Pike
 * VM, linear in the subject's length, never the platform `RegExp` (no backtracking).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PanelVis } from '../api/types';
import { resolveFields, type FieldInfo } from './fields';
import { compileRegex, fullMatch } from './regexVm';

/** The median of `n` timed runs of `f`, ms. */
function median(n: number, f: () => void): number {
  const times: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    f();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(n / 2)] ?? Infinity;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('unit:field-config regex VM (T28 §7)', () => {
  it('the classic backtracking trap runs in linear time', () => {
    const p = `${'a{1,16}'.repeat(12)}b`;
    expect(p.length).toBeLessThanOrEqual(200);
    const prog = compileRegex(p);
    expect(prog).not.toBeNull();
    if (prog === null) return;
    const s = 'a'.repeat(50);
    expect(fullMatch(prog, s)).toBe(false);
    expect(median(5, () => fullMatch(prog, s))).toBeLessThan(5);
  });

  it('the largest valid program over the longest subject stays in budget', () => {
    const alts = Array.from({ length: 97 }, (_, i) => String.fromCodePoint(0x100 + i));
    alts[2] = 'c';
    const p = `(${alts.join('|')}){16}`;
    expect(Array.from(p).length).toBeLessThanOrEqual(200);
    const prog = compileRegex(p);
    expect(prog).not.toBeNull();
    if (prog === null) return;
    const s = 'c'.repeat(256);
    expect(fullMatch(prog, s)).toBe(false);
    expect(fullMatch(prog, 'c'.repeat(16))).toBe(true);
    expect(median(5, () => fullMatch(prog, s))).toBeLessThan(20);
  });

  it('resolveFields never constructs a RegExp', () => {
    const vis: PanelVis = {
      kind: 'line',
      fields: {
        overrides: [
          { match: { by: 'regex', pattern: '^rx.*' }, set: { decimals: 1 } },
          { match: { by: 'regex', pattern: '(a|b)*c' }, set: { decimals: 2 } },
        ],
      },
    };
    const fields: FieldInfo[] = ['rx0', 'abc', 'tx'].map((key) => ({
      key,
      shownName: key,
      labelText: key,
      labels: {},
      type: 'number',
      source: { ref: 'A', rateApplied: false },
    }));
    const spy = vi.spyOn(globalThis, 'RegExp');
    const r = resolveFields(vis, 'line', fields);
    expect(spy).not.toHaveBeenCalled();
    expect(r.map((f) => f.decimals)).toEqual([1, 2, null]);
  });
});

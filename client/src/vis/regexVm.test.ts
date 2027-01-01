/**
 * The browser's portable regex matcher (#421; T28-002, T28 §7): a Thompson program run by a Pike
 * VM, linear in the subject's length, never the platform `RegExp` (no backtracking). Its time
 * budgets are in `regexVm.perf.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PanelVis } from '../api/types';
import { resolveFields, type FieldInfo } from './fields';
import { capture, compileCapture, compileRegex, fullMatch } from './regexVm';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('unit:field-config regex VM (T28 §7)', () => {
  it('the classic backtracking trap ends without a match', () => {
    const p = `${'a{1,16}'.repeat(12)}b`;
    expect(p.length).toBeLessThanOrEqual(200);
    const prog = compileRegex(p);
    expect(prog).not.toBeNull();
    if (prog === null) return;
    const s = 'a'.repeat(50);
    expect(fullMatch(prog, s)).toBe(false);
  });

  it('the largest valid program over the longest subject', () => {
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

describe('capture', () => {
  const first = (p: string, s: string): string | null => {
    const c = compileCapture(p);
    return c === null ? null : capture(c.program, s);
  };

  it('answers as the platform matcher does, leftmost and as greedy as written', () => {
    const cases: [string, string][] = [
      ['instance="([^"]+)"', 'up{instance="a:9100",job="n"} 1 1700000000'],
      ['(.*):.*', 'a:b:c'],
      ['(.*?):.*', 'a:b:c'],
      ['(a+)(b+)', 'xaabbb'],
      ['^pod-(\\w+)$', 'pod-x1'],
      ['^pod-(\\w+)$', 'my-pod-x1'],
      ['(a|ab)(c|bcd)', 'abcd'],
      ['(\\d{2,3})', 'v12345'],
      ['x(y)?z', 'xz'],
      ['(é.)', 'caé𝒳!'],
      ['(a*)', 'baa'],
      ['(?:a|b)(c)', 'acbc'],
    ];
    for (const [p, s] of cases) {
      const m = new RegExp(p, 'u').exec(s);
      expect(first(p, s), `${p} on ${s}`).toBe(m === null ? null : (m[1] ?? ''));
    }
  });

  it('counts the groups, refuses what the subset refuses, and leaves fullMatch alone', () => {
    expect(compileCapture('(a)(?:b)(c)')?.groups).toBe(2);
    expect(compileCapture('a+')?.groups).toBe(0);
    for (const p of ['(?=a)', '(?<v>a)', '\\s', '(a']) expect(compileCapture(p)).toBeNull();
    const lazy = compileRegex('a(b*?)c');
    expect(lazy !== null && fullMatch(lazy, 'abbc')).toBe(true);
    expect(compileRegex('(a)b')?.size).toBe(3);
  });

  it('refuses what isn’t in the subset at once, whatever stands before it', () => {
    const t0 = performance.now();
    for (const x of ['[^a]', '[^]a]', '[a]', '(a)', 'a{2}', '\\.', '[^\\]]'])
      for (const end of [
        '[a',
        '[^',
        '\\s',
        '[a]]',
        '{',
        '(?=a)',
        '[\\D]',
        'a{17}',
        '[[:alpha:]]',
      ]) {
        expect(compileRegex(x.repeat(49) + end), x + end).toBeNull();
        expect(compileRegex(x.repeat(9)), x).not.toBeNull();
      }
    expect(compileCapture('[^a]'.repeat(5_000) + '[a')).toBeNull();
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it('as deep as groups and repeats can go', () => {
    const p = '(((|a){16}){16}){8}';
    const program = compileRegex(p);
    expect(program !== null && fullMatch(program, 'aaa')).toBe(true);
    expect(first('(((|a){16}){16}){4}', 'aaa')).not.toBeNull();
    // A group costs two states more, and then it is too large.
    expect(compileCapture(p)).toBeNull();
  });

  it('is linear on a pattern that makes a backtracking matcher explode', () => {
    const t0 = performance.now();
    expect(first('(a*a*a*a*a*a*a*a*)b', 'a'.repeat(3000))).toBeNull();
    expect(performance.now() - t0).toBeLessThan(3000);
  });
});

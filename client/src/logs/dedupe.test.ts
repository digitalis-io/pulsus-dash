// unit:log-dedupe (T26 §10, #372): `sameLine` in Exact, Numbers and Signature against a regex
// reference on a seeded corpus and without making a string, the groups of fixture K in each mode
// (same level only), and the incremental index over appended, re-fetched and evicted pages
// (T26-021, T26-022).
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LogLevel } from '../data/logFrame';
import { logFrame } from '../test/logFrames';
import {
  DedupeIndex,
  heldSequence,
  matchSequence,
  sameLine,
  type DedupeMode,
  type ShownSequence,
} from './dedupe';
import { LogBuffer, type PageResult } from './logBuffer';

/** Fixture K (T26 §10): 10 rows in display order; rows 4 and 5 `error`, the rest `info`. */
const K_LINES = [
  'GET /a 200 12ms',
  'GET /a 200 12ms',
  'GET /a 200 15ms',
  'GET /b 404 3ms',
  'GET /b 404 3ms',
  'GET /b 404 3ms',
  'user=alice logged in',
  'user=bob logged in',
  'GET /a 200 12ms',
  'GET /a 200 12ms',
];
const K_LEVELS: readonly LogLevel[] = K_LINES.map((_, i) =>
  i === 4 || i === 5 ? 'error' : 'info',
);

const page = (from: number, to: number, cursor: string | null): PageResult => ({
  frame: logFrame(
    K_LINES.slice(from, to).map((line, j) => ({
      ts: BigInt(100 - from - j),
      level: K_LEVELS[from + j] ?? 'info',
      line,
    })),
  ),
  cursor,
});

/** Fixture K held in one page, or in two (0–4 and 5–9). */
function bufferK(split = false, caps: { entries?: number } = {}): LogBuffer {
  const b = new LogBuffer(caps);
  if (split) {
    b.accept(0, page(0, 5, 'c1'), null);
    b.accept(1, page(5, 10, null), null);
  } else b.accept(0, page(0, 10, null), null);
  return b;
}

/** The groups of `s` as `start×count` (count 1 as the start alone), by ordinal. */
function groups(s: ShownSequence): string[] {
  return Array.from({ length: s.length }, (_, i) => {
    const c = s.countAt(i);
    return c === 1 ? String(s.ordAt(i)) : `${String(s.ordAt(i))}×${String(c)}`;
  });
}

function run(mode: Exclude<DedupeMode, 'off'>, b: LogBuffer, input?: ShownSequence): DedupeIndex {
  const x = new DedupeIndex(mode);
  let done = false;
  for (let i = 0; i < 100 && !done; i += 1) done = x.step(b, input ?? heldSequence(b), 3);
  expect(done).toBe(true);
  return x;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('unit:log-dedupe', () => {
  it('D1 exact: 7 rows, 3 hidden; row 3 is info, so it does not join 4–5', () => {
    const x = run('exact', bufferK());
    expect(groups(x.view())).toEqual(['0×2', '2', '3', '4×2', '6', '7', '8×2']);
    expect(x.hidden).toBe(3);
  });

  it('D2 numbers: 6 rows, 4 hidden', () => {
    const x = run('numbers', bufferK());
    expect(groups(x.view())).toEqual(['0×3', '3', '4×2', '6', '7', '8×2']);
    expect(x.hidden).toBe(4);
  });

  it('D3 signature: 4 rows, 6 hidden; an error never folds into an info line', () => {
    const x = run('signature', bufferK());
    expect(groups(x.view())).toEqual(['0×4', '4×2', '6×2', '8×2']);
    expect(x.hidden).toBe(6);
    const v = x.view();
    expect(Array.from({ length: v.length }, (_, i) => v.hitAt(i))).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(Array.from({ length: v.length }, (_, i) => v.gapBefore(i))).toEqual([0, 0, 0, 0]);
  });

  it('D4 incremental: page 2 joins the last group; eviction trims to the held rows', () => {
    const b = new LogBuffer({ entries: 5 });
    b.accept(0, page(0, 5, 'c1'), null);
    const x = new DedupeIndex('exact');
    while (!x.step(b, heldSequence(b), 2));
    expect(groups(x.view())).toEqual(['0×2', '2', '3', '4']);
    const v0 = x.version;
    // Page 2 (ordinals 5–9) arrives and page 1 is evicted (the cap is 5 entries): what is left are
    // the groups of the held rows only.
    b.accept(1, page(5, 10, null), null);
    expect(b.firstOrd).toBe(5);
    while (!x.step(b, heldSequence(b), 2));
    expect(x.version).toBeGreaterThan(v0);
    expect(groups(x.view())).toEqual(['5', '6', '7', '8×2']);
    expect(x.hidden).toBe(1);
  });

  it('D5 the same groups whether the pages come at once or one by one', () => {
    for (const mode of ['exact', 'numbers', 'signature'] as const) {
      const one = run(mode, bufferK());
      expect(one.view().length, mode).toBeGreaterThan(0);
      const b = new LogBuffer();
      b.accept(0, page(0, 5, 'c1'), null);
      const x = new DedupeIndex(mode);
      while (!x.step(b, heldSequence(b), 4));
      b.accept(1, page(5, 10, null), null);
      while (!x.step(b, heldSequence(b), 4));
      expect(groups(x.view()), mode).toEqual(groups(one.view()));
      expect(x.hidden, mode).toBe(one.hidden);
    }
  });

  it('D6 a re-fetched head page joins the first group; an evicted tail page is dropped', () => {
    // Pages A 0–2, B 3–5, C 6–9 under a cap of 7 entries: C evicts A.
    const b = new LogBuffer({ entries: 7 });
    b.accept(0, page(0, 3, 'c1'), null);
    b.accept(1, page(3, 6, 'c2'), null);
    b.accept(2, page(6, 10, null), null);
    expect([b.firstOrd, b.endOrd]).toEqual([3, 10]);
    const x = new DedupeIndex('signature');
    while (!x.step(b, heldSequence(b), 4));
    expect(groups(x.view())).toEqual(['3', '4×2', '6×2', '8×2']);
    // A is fetched again at the head and C goes: 0–2 join the group at 3.
    expect(b.accept(0, page(0, 3, 'c1'), null)).toBe('prepended');
    expect([b.firstOrd, b.endOrd]).toEqual([0, 6]);
    while (!x.step(b, heldSequence(b), 2));
    expect(groups(x.view())).toEqual(['0×4', '4×2']);
    expect(x.hidden).toBe(4);
  });

  it('D7 over a filtered sequence it rebuilds when the sequence changes', () => {
    const b = bufferK();
    // Filter `12ms`: rows 0, 1, 8, 9, consecutive in the filtered list (no gap without context).
    const a = run('exact', b, matchSequence([0, 1, 8, 9], 4));
    expect(groups(a.view())).toEqual(['0×4']);
    expect(a.hidden).toBe(3);
    // Filter `GET`: rows 0–5, 8, 9 (the index continues over the same array as it grows).
    const ords = [0, 1, 2, 3, 4];
    const x = new DedupeIndex('numbers');
    while (!x.step(b, matchSequence(ords, ords.length), 2));
    expect(groups(x.view())).toEqual(['0×3', '3', '4']);
    ords.push(5, 8, 9);
    while (!x.step(b, matchSequence(ords, ords.length), 2));
    expect(groups(x.view())).toEqual(['0×3', '3', '4×2', '8×2']);
    // A new array is a new sequence: rebuilt.
    while (!x.step(b, matchSequence([6, 7], 2), 2));
    expect(groups(x.view())).toEqual(['6', '7']);
  });

  it('D8 sameLine: the modes against a regex reference on a seeded corpus', () => {
    const next = rng(372);
    const ref: Record<Exclude<DedupeMode, 'off'>, (s: string) => string> = {
      exact: (s) => s,
      numbers: (s) => s.replace(/[0-9]+/g, '0'),
      signature: (s) => s.replace(/[\p{L}\p{N}]/gu, '').replace(/\s+/g, ' '),
    };
    let equal = 0;
    for (let i = 0; i < 2000; i += 1) {
      const a = corpusLine(next);
      const b = next() < 0.5 ? corpusLine(next) : mutate(a, next);
      for (const mode of ['exact', 'numbers', 'signature'] as const) {
        const want = ref[mode](a) === ref[mode](b);
        if (want) equal += 1;
        expect(sameLine(mode, a, b), `${mode}: ${JSON.stringify([a, b])}`).toBe(want);
        expect(sameLine(mode, b, a), `${mode} reversed`).toBe(want);
      }
    }
    // The corpus has both answers in every mode.
    expect(equal).toBeGreaterThan(500);
    expect(equal).toBeLessThan(5500);
  });

  it('D9 sameLine makes no string: 10⁵ pairs without a string method or a regex', () => {
    const next = rng(9);
    const pairs = Array.from({ length: 1000 }, () => {
      const a = corpusLine(next);
      return [a, mutate(a, next)] as const;
    });
    // Warm: the letter and digit classes of non-ASCII characters are cached once.
    for (const [a, b] of pairs)
      for (const m of ['exact', 'numbers', 'signature'] as const) sameLine(m, a, b);
    const makers = [
      vi.spyOn(String.prototype, 'slice'),
      vi.spyOn(String.prototype, 'substring'),
      vi.spyOn(String.prototype, 'replace'),
      vi.spyOn(String.prototype, 'replaceAll'),
      vi.spyOn(String.prototype, 'split'),
      vi.spyOn(String.prototype, 'toLowerCase'),
      vi.spyOn(String.prototype, 'normalize'),
      vi.spyOn(String.prototype, 'charAt'),
      vi.spyOn(String.prototype, 'at'),
      vi.spyOn(String.prototype, 'concat'),
      vi.spyOn(String, 'fromCharCode'),
      vi.spyOn(String, 'fromCodePoint'),
      vi.spyOn(RegExp.prototype, 'test'),
      vi.spyOn(RegExp.prototype, 'exec'),
    ];
    let same = 0;
    for (let k = 0; k < 100; k += 1) {
      for (const [a, b] of pairs) {
        if (sameLine('exact', a, b)) same += 1;
        if (sameLine('numbers', a, b)) same += 1;
        if (sameLine('signature', a, b)) same += 1;
      }
    }
    const calls = makers.map((m) => m.mock.calls.length);
    vi.restoreAllMocks();
    expect(calls).toEqual(makers.map(() => 0));
    // A quarter of the pairs are the same line: equal in every mode.
    expect(same).toBeGreaterThanOrEqual(100 * 3 * pairs.filter(([a, b]) => a === b).length);
  });
});

/** A seeded generator (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), a | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** Tokens of the corpus: ASCII and other letters and digits, white space of several kinds,
 *  punctuation, an emoji and an astral letter. */
const TOKENS = [
  'GET',
  'user',
  'é',
  'ß',
  '漢字',
  '𝒜',
  '😀',
  '٣',
  '12',
  '7',
  '0042',
  ' ',
  '  ',
  '\t',
  ' ',
  '　',
  '/',
  '=',
  '-',
  ':',
  '"',
  '.',
] as const;

function corpusLine(next: () => number): string {
  const n = 1 + Math.floor(next() * 10);
  let s = '';
  for (let i = 0; i < n; i += 1) s += TOKENS[Math.floor(next() * TOKENS.length)] ?? '';
  return s;
}

/** `a` with a token changed, added or dropped, or as is. */
function mutate(a: string, next: () => number): string {
  const r = next();
  const t = TOKENS[Math.floor(next() * TOKENS.length)] ?? '';
  if (r < 0.25) return a;
  if (r < 0.5) return a + t;
  if (r < 0.75) return t + a;
  return a.replace(/[0-9]+/, String(Math.floor(next() * 1000)));
}

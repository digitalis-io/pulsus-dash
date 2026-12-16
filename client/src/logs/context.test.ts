// unit:log-context (T26 §10, #373): `contextSequence` over fixture K's hits for `12ms` with
// Context 2 (runs 0–3 and 6–9, row 6 after a gap of 2), the merge of overlapping and touching
// ranges, the clip to the held range, a gap before the first run, the dedupe stage over the
// context sequence (Exact: 6 rows, never across a gap or a role), and a build of 100 000 shown rows
// in one pass over the hits (T26-020, T26-021, T26-023, T26-027).
import { describe, expect, it } from 'vitest';
import type { LogLevel } from '../data/logFrame';
import { logFrame } from '../test/logFrames';
import { CONTEXT_CHOICES, contextSequence } from './context';
import { DedupeIndex, heldSequence, matchSequence, type ShownSequence } from './dedupe';
import { LogBuffer } from './logBuffer';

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

function bufferK(): LogBuffer {
  const b = new LogBuffer({});
  b.accept(
    0,
    {
      frame: logFrame(
        K_LINES.map((line, j) => ({ ts: BigInt(100 - j), level: K_LEVELS[j] ?? 'info', line })),
      ),
      cursor: null,
    },
    null,
  );
  return b;
}

const ords = (s: ShownSequence): number[] => Array.from({ length: s.length }, (_, i) => s.ordAt(i));
const hits = (s: ShownSequence): number[] =>
  Array.from({ length: s.length }, (_, i) => i)
    .filter((i) => s.hitAt(i))
    .map((i) => s.ordAt(i));
const gaps = (s: ShownSequence): number[] =>
  Array.from({ length: s.length }, (_, i) => s.gapBefore(i));

describe('unit:log-context', () => {
  it('C1 fixture K, filter 12ms, Context 2: runs 0–3 and 6–9; row 6 carries a gap of 2', () => {
    const s = contextSequence([0, 1, 8, 9], 4, { from: 0, to: 10 }, 2);
    expect(s.length).toBe(8);
    expect(ords(s)).toEqual([0, 1, 2, 3, 6, 7, 8, 9]);
    expect(hits(s)).toEqual([0, 1, 8, 9]);
    expect(gaps(s)).toEqual([0, 0, 0, 0, 2, 0, 0, 0]);
    for (let i = 0; i < s.length; i += 1) expect(s.countAt(i)).toBe(1);
    expect(CONTEXT_CHOICES).toEqual([0, 2, 5, 10]);
  });

  it('C2 overlapping and touching ranges merge; ranges clip to the held range', () => {
    // 3 ± 2 = 1–5 and 8 ± 2 = 6–10 touch: one run, clipped to the held 0–9 (to 10).
    const touch = contextSequence([3, 8], 2, { from: 0, to: 10 }, 2);
    expect(ords(touch)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // The first run after skipped held rows carries the gap too.
    expect(gaps(touch)).toEqual([1, 0, 0, 0, 0, 0, 0, 0, 0]);
    // Held 100–200: 102 ± 5 clips at 100; 190 ± 5 = 185–195.
    const clip = contextSequence([102, 190], 2, { from: 100, to: 200 }, 5);
    expect(ords(clip)).toEqual([
      100, 101, 102, 103, 104, 105, 106, 107, 185, 186, 187, 188, 189, 190, 191, 192, 193, 194, 195,
    ]);
    expect(clip.gapBefore(8)).toBe(185 - 108);
    expect(hits(clip)).toEqual([102, 190]);
    // Only the first `n` hits count; a hit outside the held range shows nothing.
    expect(ords(contextSequence([5, 50], 1, { from: 0, to: 20 }, 2))).toEqual([3, 4, 5, 6, 7]);
    expect(contextSequence([50], 1, { from: 0, to: 20 }, 2).length).toBe(0);
    expect(contextSequence([], 0, { from: 0, to: 20 }, 10).length).toBe(0);
  });

  it('C3 a new build is a new source (dedupe after it rebuilds)', () => {
    const a = contextSequence([0], 1, { from: 0, to: 10 }, 2);
    const b = contextSequence([0], 1, { from: 0, to: 10 }, 2);
    expect(ords(a)).toEqual([0, 1, 2]);
    expect(ords(b)).toEqual(ords(a));
    expect(a.source).not.toBe(b.source);
  });

  it('C4 context and dedupe: Exact over the context sequence gives 6 rows', () => {
    const buffer = bufferK();
    const s = contextSequence([0, 1, 8, 9], 4, { from: 0, to: 10 }, 2);
    const x = new DedupeIndex('exact');
    while (!x.step(buffer, s, 3));
    const v = x.view();
    const rows = Array.from({ length: v.length }, (_, g) => {
      const c = v.countAt(g);
      const o = String(v.ordAt(g));
      return `${c > 1 ? `${o}×${String(c)}` : o}${v.hitAt(g) ? ' hit' : ''}`;
    });
    expect(rows).toEqual(['0×2 hit', '2', '3', '6', '7', '8×2 hit']);
    expect(v.gapBefore(3)).toBe(2);
    expect(x.hidden).toBe(2);
  });

  it('C5 dedupe never joins a hit and a context row, nor rows across a gap', () => {
    const buffer = bufferK();
    // Hit 1 (12ms) with context 0 (12ms, the same line): roles differ, no group.
    const s = contextSequence([1], 1, { from: 0, to: 10 }, 2);
    const x = new DedupeIndex('exact');
    while (!x.step(buffer, s, 10));
    expect(x.view().length).toBe(4);
    // Hits 0 and 9 with Context 0-free ranges far apart: 8 and 9 (12ms) follow a gap after 0–2.
    const t = contextSequence([0, 9], 2, { from: 0, to: 10 }, 2);
    expect(ords(t)).toEqual([0, 1, 2, 7, 8, 9]);
    expect(gaps(t)).toEqual([0, 0, 0, 4, 0, 0]);
  });

  it('C6 100 000 shown rows build in one pass over the hits (reported)', () => {
    // A hit every 21 rows with Context 10: runs that touch, 100 000 rows from 4 762 hits.
    const hitOrds: number[] = [];
    for (let o = 10; o < 100_000; o += 21) hitOrds.push(o);
    const t0 = performance.now();
    const s = contextSequence(hitOrds, hitOrds.length, { from: 0, to: 100_000 }, 10);
    const ms = performance.now() - t0;
    expect(s.length).toBe(100_000);
    expect(s.ordAt(99_999)).toBe(99_999);
    expect(s.gapBefore(0)).toBe(0);
    // Read every row in order, as the dedupe stage does.
    let hitCount = 0;
    for (let i = 0; i < s.length; i += 1) if (s.hitAt(i)) hitCount += 1;
    expect(hitCount).toBe(hitOrds.length);
    // Sparse hits: one run each, every run after a gap.
    const sparse: number[] = [];
    for (let o = 1_000; o < 1_000_000; o += 1_000) sparse.push(o);
    const sp = contextSequence(sparse, sparse.length, { from: 0, to: 1_000_000 }, 5);
    expect(sp.length).toBe(sparse.length * 11);
    expect(sp.ordAt(11)).toBe(1_995);
    expect(sp.gapBefore(11)).toBe(1_995 - 1_006);
    console.info(`unit:log-context build of 100 000 rows: ${ms.toFixed(2)} ms`);
  });

  it('C7 a dedupe group holds the ordinals it folds, also when they are not contiguous', () => {
    const buffer = bufferK();
    const s = contextSequence([0, 1, 8, 9], 4, { from: 0, to: 10 }, 2);
    const x = new DedupeIndex('exact');
    while (!x.step(buffer, s, 3));
    const v = x.view();
    // Groups 0×2, 2, 3, 6, 7, 8×2.
    expect(v.holds?.(0, 1)).toBe(true);
    expect(v.holds?.(0, 2)).toBe(false);
    expect(v.holds?.(5, 9)).toBe(true);
    expect(v.holds?.(4, 8)).toBe(false);
    // Over Filter lines' matches 0, 1, 8, 9 Exact makes one group: 0, 1, 8 and 9, not 2–7.
    const m = new DedupeIndex('exact');
    const matches = matchSequence([0, 1, 8, 9], 4);
    while (!m.step(buffer, matches, 3));
    const mv = m.view();
    expect(mv.length).toBe(1);
    expect([0, 1, 8, 9].map((o) => mv.holds?.(0, o))).toEqual([true, true, true, true]);
    expect([2, 5, 7].map((o) => mv.holds?.(0, o))).toEqual([false, false, false]);
    // Over the held rows a group holds its run of ordinals.
    const h = new DedupeIndex('exact');
    while (!h.step(buffer, heldSequence(buffer), 3));
    expect(h.view().holds?.(0, 1)).toBe(true);
    expect(h.view().holds?.(0, 2)).toBe(false);
  });
});

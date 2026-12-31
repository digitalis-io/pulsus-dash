/** `prop:path-covers` (T23-040): the path of any tree, and the two examples of the plan. */
import { describe, expect, it } from 'vitest';
import typical from '../../../../wire/fixtures/trace-lines/typical.ndjson?raw';
import type { MadeStep } from '../../api/stub/traces/build';
import { mulberry32 } from '../../test/random';
import { isLost, waitedFor } from './path';
import { pathWords, readSteps, readText, step } from '../../test/traceKit';

describe('the path', () => {
  it('typical: the wait for a connection holds three times 589 ms, and all adds up', () => {
    const r = readText(typical);
    const words = pathWords(r).filter((w) => w.startsWith('wait for connection'));
    expect(words).toEqual([
      'wait for connection 455-1044',
      'wait for connection 1139-1728',
      'wait for connection 1903-2492',
    ]);
    expect(r.facts.held.reduce((a, b) => a + b, 0)).toBe(2840e6);
  });

  it('of children that end together the one that began last holds, and a call’s other side is cut to it', () => {
    const root = step(null, 'root', 0, 100);
    const early = step(root, 'early', 10, 80);
    const late = step(root, 'late', 40, 80, { kind: 3 });
    const over = step(late, 'over', 50, 85, { kind: 2 });
    expect(pathWords(readSteps([root, early, late, over]))).toEqual([
      'root 0-10',
      'early 10-40',
      'late 40-50',
      'over 50-80',
      'root 80-100',
    ]);
  });
});

/** A tree with overlaps, clocks that differ, steps without a length, missing parents, rings and ids twice. */
function madeUp(random: () => number): MadeStep[] {
  const n = 1 + Math.floor(random() * 40);
  const out: MadeStep[] = [];
  for (let i = 0; i < n; i++) {
    const p = out[Math.floor(random() * i)];
    const [from, to] = p === undefined ? [0, 1000] : [p.start / 1e6, (p.end ?? p.start) / 1e6];
    const room = Math.max(1, to - from);
    const start = Math.max(0, Math.round(from + (random() * 1.3 - 0.15) * room));
    const end = start + Math.round(random() ** 2 * room);
    const s = step(
      i === 0 || random() < 0.02 ? null : (p ?? null),
      `s${String(i % 7)}`,
      start,
      end,
      { kind: Math.floor(random() * 6) },
    );
    const odd = random();
    out.push(
      odd < 0.03
        ? { ...s, parent: 'ffffffffffffffff' }
        : odd < 0.05
          ? { ...s, id: p?.id ?? s.id }
          : odd < 0.07
            ? { ...s, end: null }
            : s,
    );
  }
  if (random() < 0.1 && out.length > 2) {
    const [, a, b] = out;
    if (a !== undefined && b !== undefined)
      out.splice(1, 2, { ...a, parent: b.id }, { ...b, parent: a.id });
  }
  return out;
}

describe('prop:path-covers', () => {
  it('2,000 trees: in order, no gap, no overlap, none outside its step, all of the first step', () => {
    const random = mulberry32(20261231);
    for (let round = 0; round < 2_000; round++) {
      const steps = madeUp(random);
      const { cols, facts } = readSteps(steps);
      const { path } = facts;
      const why = `round ${String(round)}: ${JSON.stringify(steps)}`;
      if (path === null) throw new Error(why);
      let at = cols.start[0] ?? 0;
      path.span.forEach((i, k) => {
        const [from = 0, to = 0] = [path.from[k], path.to[k]];
        expect(from, why).toBe(at);
        expect(to, why).toBeGreaterThan(from);
        expect(from, why).toBeGreaterThanOrEqual(cols.start[i] ?? 0);
        expect(to, why).toBeLessThanOrEqual(cols.end[i] ?? 0);
        if (k > 0) expect(path.span[k - 1], why).not.toBe(i);
        // Nobody on it, nor above them, is one that may not have been waited for.
        for (let s = i; s >= 0; s = cols.parent[s] ?? -1) expect(waitedFor(cols, s), why).toBe(0);
        const unsure = path.unsure[k] ?? NaN;
        expect(unsure, why).toBeGreaterThanOrEqual(0);
        expect(unsure, why).toBeLessThanOrEqual(to - from);
        let doubtful = 0;
        for (let t = from; t < to; t += 1e6) {
          const now = cols.parent.some(
            (p, c) =>
              (p === i || isLost(cols, c)) &&
              waitedFor(cols, c) === 2 &&
              (cols.start[c] ?? 0) <= t &&
              (cols.end[c] ?? 0) > t,
          );
          if (now) doubtful += 1e6;
        }
        expect(unsure, why).toBe(doubtful);
        at = to;
      });
      expect(at, why).toBe(cols.end[0]);
      facts.own.forEach((own, i) => {
        expect(own, why).toBeGreaterThanOrEqual(0);
        expect(own, why).toBeLessThanOrEqual((cols.end[i] ?? 0) - (cols.start[i] ?? 0));
        // Who holds isn't waiting for a child: it holds with its own time.
        expect(facts.held[i], why).toBeLessThanOrEqual(own);
      });
    }
  });
});

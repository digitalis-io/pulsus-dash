/**
 * `bench:trace-worker-1e5` (T23-043): 100,000 steps read and worked out within 1.5 s of the worker's own time, whatever their
 * shape: a job of many batches, all steps below one, and a step whose stretches and doubtful children take turns.
 */
import { describe, expect, it } from 'vitest';
import { linesFor, textOf, type MadeStep } from '../../api/stub/traces/build';
import { wide } from '../../api/stub/traces/large';
import { steadyMs } from '../../test/steady';
import { chunksOf, reading } from '../../test/traceKit';

const BUDGET_MS = 1_500;

const N = 100_000;
const US = 1_000;
const id = (i: number): string => (i + 1).toString(16).padStart(16, '0');
const under = (i: number, name: string, kind: number, from: number, to: number): MadeStep => ({
  id: id(i),
  parent: id(0),
  name,
  kind,
  start: from * US,
  end: to * US,
});
const top = (kind: number): MadeStep => ({ ...under(0, 'top', kind, 0, 10 * N), parent: '' });

/** One caller of all, with work of its own after each call. */
const row = (): MadeStep[] => [
  top(1),
  ...Array.from({ length: N - 1 }, (_, k) => under(k + 1, 'call', 1, 10 * k + 2, 10 * k + 4)),
];
/** Calls, and between them steps whose message nobody recorded. */
const doubts = (): MadeStep[] => [
  top(2),
  ...Array.from({ length: N - 1 }, (_, k) =>
    k % 3 === 0
      ? under(k + 1, 'call', 3, 10 * k, 10 * k + 1)
      : under(k + 1, 'handle', 5, 10 * k + 1, 10 * k + 10),
  ),
];
/** The same with steps whose caller wasn't received. */
const lost = (): MadeStep[] =>
  doubts().map((s, k) => (k % 3 === 2 ? { ...s, parent: 'f'.repeat(16) } : s));

describe('bench:trace-worker-1e5', () => {
  it.each([
    ['batches', wide],
    ['one row', row],
    ['doubts between calls', doubts],
    ['lost callers between calls', lost],
  ] as const)('reads 100,000 steps in 1.5 s: %s', async (name, made) => {
    const text = textOf(linesFor({ id: '7ace', startNs: '0', steps: made() }));
    const ms = await steadyMs(
      () => {
        const { said, take } = reading();
        for (const bytes of chunksOf(text, 1 << 16)) take({ t: 'chunk', bytes });
        take({ t: 'done' });
        if (said.at(-1)?.t !== 'end') throw new Error('not read');
      },
      { budgetMs: BUDGET_MS, batch: 1, samples: 3, rounds: 4 },
    );
    console.info(
      `bench:trace-worker-1e5 ${name}: ${ms.toFixed(0)} ms, ${(text.length / 1e6).toFixed(1)} MB`,
    );
    expect(ms).toBeLessThan(BUDGET_MS);
  });
});

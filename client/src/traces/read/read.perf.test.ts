/** `bench:trace-worker-1e5` (T23-043): 100,000 steps read and worked out within 1.5 s of the worker's own time. */
import { describe, expect, it } from 'vitest';
import { linesFor, textOf } from '../../api/stub/traces/build';
import { wide } from '../../api/stub/traces/large';
import { steadyMs } from '../../test/steady';
import { chunksOf, reading } from '../../test/traceKit';

const BUDGET_MS = 1_500;

describe('bench:trace-worker-1e5', () => {
  it('reads 100,000 steps in 1.5 s', async () => {
    const text = textOf(linesFor({ id: '7ace', startNs: '0', steps: wide() }));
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
      `bench:trace-worker-1e5: ${ms.toFixed(0)} ms, ${(text.length / 1e6).toFixed(1)} MB`,
    );
    expect(ms).toBeLessThan(BUDGET_MS);
  });
});

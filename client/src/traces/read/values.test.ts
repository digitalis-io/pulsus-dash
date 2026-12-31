/**
 * `unit:splits` (T23-041): the rule that chooses what splits a trace, over `wire/fixtures/trace-splits`, which the server's
 * rule for lists is held against, too (`unit:splits-parity`).
 */
import { describe, expect, it } from 'vitest';
import type { TraceAttribute } from '../../api/traces';
import { readSteps, step } from '../../test/traceKit';
import type { MadeStep } from '../../api/stub/traces/build';

interface Case {
  readonly about: string;
  readonly steps: readonly {
    readonly parent: number;
    readonly kind: number;
    readonly resource: Record<string, string | number>;
    readonly attrs: Record<string, string>;
  }[];
  readonly splits: readonly { by: TraceAttribute; values: number; score: number }[];
  readonly chosen: TraceAttribute;
}

const files = import.meta.glob<Case>('../../../../wire/fixtures/trace-splits/*.json', {
  eager: true,
  import: 'default',
});

describe('unit:splits', () => {
  it('has its cases', () => {
    expect(Object.keys(files)).toHaveLength(8);
  });

  it.each(Object.values(files).map((c) => [c.about, c] as const))('%s', (_, c) => {
    const steps: MadeStep[] = [];
    c.steps.forEach((s, i) => {
      const { kind, resource, attrs } = s;
      steps.push(
        step(steps[s.parent] ?? null, `step ${String(i)}`, i, 1000 - i, { kind, resource, attrs }),
      );
    });
    const { splits, facts } = readSteps(steps);
    expect(splits).toEqual(
      c.splits.map((s) => ({ ...s, score: expect.closeTo(s.score, 9) as number })),
    );
    expect(facts.by).toEqual(c.chosen);
  });
});

/**
 * The problem series of a linked rule on its panel (T27-009, #526 §4.3): a displayed series whose
 * source ref is the rule's ref and whose raw key is a problem key; never through another ref.
 */
import { describe, expect, it } from 'vitest';
import { EMPTY_COMPLETENESS } from '../test/histogramFixtures';
import type { SeriesFrame } from '../data/frames';
import { fromRange } from '../vis/autovis';
import { mergeOutcomes, mergeRuns, refKey } from '../boards/mergeRuns';
import type { PanelOutcome } from '../boards/panelRun';
import type { PanelRun } from '../boards/usePanelRun';
import { problemSeriesKeys } from './problemKeys';

const PLANNED = {
  query: 'q',
  expanded: 'q',
  bytes: 1,
  valueType: 'vector' as const,
  rateCandidate: false,
  rateApplied: false,
  histogram: false,
};

const ser = (key: string): SeriesFrame => ({
  key,
  labels: { k: key },
  timestamps: Float64Array.from([0, 1000]),
  values: Float64Array.from([1, 2]),
});

function outcome(tag: string, keys: readonly string[]): PanelOutcome {
  return {
    key: ['data', 'panel', 'demo', 'p-1', tag],
    planned: { ...PLANNED, query: tag, expanded: tag },
    result: fromRange({
      startMs: 0,
      endMs: 2000,
      stepMs: 1000,
      series: keys.map(ser),
      completeness: EMPTY_COMPLETENESS,
    }),
  };
}

function run(o: PanelOutcome): PanelRun {
  return {
    text: 't',
    blocked: null,
    missing: [],
    tooMany: null,
    refusal: null,
    ready: true,
    outcome: o,
    error: null,
    diagnostics: [],
    fetching: false,
    stepMs: 1000,
    expanded: o.planned.expanded,
    stream: null,
    placeholder: false,
    retry: () => undefined,
    store: 'off',
    rank: null,
    stale: [],
  };
}

const K1 = '00000000000000a1';
const K2 = '00000000000000b2';

describe('problem series keys', () => {
  it('(a) ref A blank, B alone: B’s raw keys, never through ref A', () => {
    const r = mergeRuns(
      [
        { ref: 'A', legendFormat: null, run: run(outcome('a', [])), blank: true },
        { ref: 'B', legendFormat: null, run: run(outcome('b', [K1, K2])), blank: false },
      ],
      null,
    );
    const o = r.outcome;
    if (o === null) throw new Error('no outcome');
    expect(problemSeriesKeys(o, 'B', new Set([K1]))).toEqual([K1]);
    expect(problemSeriesKeys(o, 'A', new Set([K1]))).toEqual([]);
    expect(problemSeriesKeys(o, null, new Set([K1]))).toEqual([]);
  });

  it('(b) A and B with equal raw keys, the rule on B: only B’s merged key', () => {
    const o = mergeOutcomes(
      [
        { ref: 'A', legendFormat: null, outcome: outcome('a', [K1]) },
        { ref: 'B', legendFormat: null, outcome: outcome('b', [K1]) },
      ],
      null,
    );
    expect(problemSeriesKeys(o, 'B', new Set([K1]))).toEqual([refKey('B', K1)]);
    expect(problemSeriesKeys(o, 'A', new Set([K1]))).toEqual([K1]);
  });

  it('(c) 101 problem keys: every one, the last kept', () => {
    const keys = Array.from({ length: 101 }, (_, i) => (i + 1).toString(16).padStart(16, '0'));
    const got = problemSeriesKeys(outcome('a', keys), 'A', new Set(keys));
    expect(got).toHaveLength(101);
    expect(got.at(-1)).toBe(keys[100]);
  });
});

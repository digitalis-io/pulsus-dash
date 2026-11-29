/**
 * unit:panel-merge (#204; SRF-030): a multi-query panel shows every ref's result set as one
 * outcome. Keys stay 16 hex digits and differ per ref, names come from the ref's legend name, the
 * panel's, or the label set with ` · R` when two refs give the same name; a blank ref is skipped,
 * the first blocked or failed ref is what the panel shows, and one ref is its own run.
 */
import { describe, expect, it } from 'vitest';
import { EMPTY_COMPLETENESS } from '../test/histogramFixtures';
import { KEY_PATTERN, type SeriesFrame } from '../data/frames';
import { fromRange } from '../vis/autovis';
import { mergeOutcomes, mergeRuns, refKey, type MergePart } from './mergeRuns';
import type { PanelOutcome } from './panelRun';
import type { PanelRun } from './usePanelRun';

const PLANNED = {
  query: 'q',
  expanded: 'q',
  bytes: 1,
  valueType: 'vector' as const,
  rateCandidate: false,
  rateApplied: false,
  histogram: false,
};

function ser(key: string, labels: Record<string, string>, values: number[]): SeriesFrame {
  return {
    key,
    labels,
    timestamps: Float64Array.from(values, (_, i) => 1000 * i),
    values: Float64Array.from(values),
  };
}

function outcome(tag: string, series: SeriesFrame[]): PanelOutcome {
  return {
    key: ['data', 'panel', 'demo', 'p-1', tag],
    planned: { ...PLANNED, query: tag, expanded: tag },
    result: fromRange({
      startMs: 0,
      endMs: 2000,
      stepMs: 1000,
      series,
      completeness: EMPTY_COMPLETENESS,
    }),
  };
}

function run(o: PanelOutcome | null, extra: Partial<PanelRun> = {}): PanelRun {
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
    expanded: o?.planned.expanded ?? null,
    stream: null,
    placeholder: false,
    retry: () => undefined,
    store: 'off',
    rank: null,
    stale: [],
    ...extra,
  };
}

const K1 = '00000000000000a1';
const K2 = '00000000000000b2';

describe('unit:panel-merge', () => {
  it('ref A keeps its keys; other refs get other 16-hex keys', () => {
    expect(refKey('A', K1)).toBe(K1);
    const keys = (['A', 'B', 'C', 'D'] as const).map((r) => refKey(r, K1));
    expect(new Set(keys).size).toBe(4);
    for (const k of keys) expect(k).toMatch(KEY_PATTERN);
  });

  it('series of every ref, in ref order, named by the ref legend, the panel legend or labels', () => {
    const parts: MergePart[] = [
      {
        ref: 'B',
        legendFormat: 'errors {{job}}',
        outcome: outcome('b', [ser(K1, { job: 'api' }, [1, 2])]),
      },
      { ref: 'A', legendFormat: null, outcome: outcome('a', [ser(K2, { job: 'db' }, [3, 4])]) },
    ];
    const m = mergeOutcomes(parts, '{{job}} total');
    expect(m.result.kind).toBe('series');
    if (m.result.kind !== 'series') return;
    expect(m.result.series.map((s) => s.name)).toEqual(['errors api', 'db total']);
    expect(m.result.series.map((s) => s.key)).toEqual([refKey('B', K1), refKey('A', K2)]);
    expect(m.planned.query).toBe('b');
    expect(m.held).toBeUndefined();
  });

  it('a name two refs both give gets the ref', () => {
    const m = mergeOutcomes(
      [
        { ref: 'A', legendFormat: null, outcome: outcome('a', [ser(K1, { job: 'x' }, [1])]) },
        { ref: 'B', legendFormat: null, outcome: outcome('b', [ser(K1, { job: 'x' }, [2])]) },
        { ref: 'C', legendFormat: 'ratio', outcome: outcome('c', [ser(K2, {}, [0.5])]) },
      ],
      null,
    );
    if (m.result.kind !== 'series') throw new Error('not series');
    expect(m.result.series.map((s) => s.name)).toEqual(['{job="x"} · A', '{job="x"} · B', 'ratio']);
  });

  it('one active ref is its own run; blank refs are skipped', () => {
    const a = run(outcome('a', [ser(K1, {}, [1])]));
    expect(mergeRuns([{ ref: 'A', legendFormat: null, run: a, blank: false }], null)).toBe(a);
    const blank = run(null, { blocked: 'empty', ready: false });
    expect(
      mergeRuns(
        [
          { ref: 'A', legendFormat: null, run: a, blank: false },
          { ref: 'B', legendFormat: null, run: blank, blank: true },
        ],
        null,
      ),
    ).toBe(a);
  });

  it('the first blocked or failed ref is shown; no outcome until every ref has one', () => {
    const a = run(outcome('a', [ser(K1, {}, [1])]));
    const failed = run(null, { error: new Error('boom') });
    const parts = [
      { ref: 'A' as const, legendFormat: null, run: a, blank: false },
      { ref: 'B' as const, legendFormat: null, run: failed, blank: false },
    ];
    expect(mergeRuns(parts, null)).toBe(failed);
    const loading = run(null, { fetching: true });
    const m = mergeRuns([parts[0] ?? parts[1]!, { ...parts[1]!, run: loading }], null);
    expect(m.outcome).toBeNull();
    expect(m.fetching).toBe(true);
    const b = run(outcome('b', [ser(K2, {}, [2])]));
    const both = mergeRuns([parts[0]!, { ...parts[1]!, run: b }], null);
    expect(both.outcome?.result.kind).toBe('series');
    if (both.outcome?.result.kind === 'series') expect(both.outcome.result.series).toHaveLength(2);
  });
});

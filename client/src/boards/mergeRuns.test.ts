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
import type { LogPager, LogPagerState } from '../logs/logPager';
import { mergeOutcomes, mergeRuns, refKey, type MergePart, type RunPart } from './mergeRuns';
import { lineFieldInfos, overrideMatchCounts, sourceOf, type FieldSources } from '../vis/fields';
import { panelView, type PanelOutcome, type PanelStream } from './panelRun';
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
  it('a variable without a value empties the panel once no other query has more to say (#888 A3f)', () => {
    const o = outcome('t', []);
    const none = run(null, { blocked: 'variableEmpty', ready: false });
    const of = (b: PanelRun) =>
      mergeRuns(
        [
          { ref: 'A', legendFormat: null, run: none, blank: false },
          { ref: 'B', legendFormat: null, run: b, blank: false },
        ],
        null,
      );
    expect(of(run(o))).toBe(none);
    for (const b of [
      run(null, { fetching: true }),
      run(null, { error: new Error('x') }),
      run(null, { blocked: 'variable' }),
    ])
      expect(of(b)).toBe(b);
  });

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

  it('a legend name two refs both set gets the ref too (review r1 #3)', () => {
    const m = mergeOutcomes(
      [
        { ref: 'A', legendFormat: 'rate', outcome: outcome('a', [ser(K1, { job: 'x' }, [1])]) },
        { ref: 'B', legendFormat: 'rate', outcome: outcome('b', [ser(K2, { job: 'y' }, [2])]) },
        { ref: 'C', legendFormat: 'ratio', outcome: outcome('c', [ser(K2, {}, [0.5])]) },
      ],
      null,
    );
    if (m.result.kind !== 'series') throw new Error('not series');
    expect(m.result.series.map((s) => s.name)).toEqual(['rate · A', 'rate · B', 'ratio']);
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

  it('one ref left by blank refs still takes its own legend name (review r3)', () => {
    const b = run(outcome('b', [ser(K1, { job: 'x' }, [1])]));
    const blank = run(null, { blocked: 'empty', ready: false });
    const m = mergeRuns(
      [
        { ref: 'A', legendFormat: null, run: blank, blank: true },
        { ref: 'B', legendFormat: 'inserts {{job}}', run: b, blank: false },
      ],
      '{{job}} total',
    );
    expect(m.blocked).toBeNull();
    const r = m.outcome?.result;
    expect(r?.kind === 'series' ? r.series.map((s) => s.name) : null).toEqual(['inserts x']);
    // Still loading: no outcome, the ref's own state.
    const loading = run(null, { fetching: true });
    const l = mergeRuns(
      [
        { ref: 'A', legendFormat: null, run: blank, blank: true },
        { ref: 'B', legendFormat: 'inserts', run: loading, blank: false },
      ],
      null,
    );
    expect(l.outcome).toBeNull();
    expect(l.fetching).toBe(true);
  });

  // Review r4: the three paths, explicit — no live ref, one live ref, two or more.
  describe('paths by live refs', () => {
    const blank = run(null, { blocked: 'empty', ready: false });
    const blankPart = (ref: 'A' | 'B' | 'C', legendFormat: string | null = null) => ({
      ref,
      legendFormat,
      run: blank,
      blank: true,
    });
    const scalarOutcome = (): PanelOutcome => ({
      key: ['data', 'panel', 'demo', 'p-1', 's'],
      planned: PLANNED,
      result: {
        kind: 'scalar',
        scalar: { value: 7, timestampMs: 1000 },
        completeness: EMPTY_COMPLETENESS,
      },
    });
    const stringOutcome = (): PanelOutcome => ({
      key: ['data', 'panel', 'demo', 'p-1', 't'],
      planned: PLANNED,
      result: { kind: 'string', value: 'hello', completeness: EMPTY_COMPLETENESS },
    });

    it('no live ref: the first run unchanged, a legend name on it or not', () => {
      expect(mergeRuns([blankPart('A', 'named'), blankPart('B')], null)).toBe(blank);
      expect(mergeRuns([blankPart('A')], 'panel')).toBe(blank);
    });

    it('one live scalar or string ref A beside a blank ref: its run unchanged', () => {
      for (const o of [scalarOutcome(), stringOutcome()]) {
        const r = run(o);
        expect(
          mergeRuns(
            [{ ref: 'A', legendFormat: 'named', run: r, blank: false }, blankPart('B')],
            null,
          ),
        ).toBe(r);
      }
      const failed = run(null, { error: new Error('boom') });
      expect(
        mergeRuns(
          [blankPart('A'), { ref: 'B', legendFormat: 'n', run: failed, blank: false }],
          null,
        ),
      ).toBe(failed);
    });

    it('one live series ref with a legend name: the same run, its series relabelled', () => {
      const r = run(outcome('b', [ser(K1, { job: 'x' }, [1, 2])]));
      const m = mergeRuns(
        [blankPart('A'), { ref: 'B', legendFormat: 'inserts {{job}}', run: r, blank: false }],
        null,
      );
      expect(m).toEqual({ ...r, outcome: m.outcome });
      expect(m.outcome?.key).toEqual(r.outcome?.key);
      const res = m.outcome?.result;
      expect(res?.kind).toBe('series');
      if (res?.kind === 'series') {
        expect(res.series.map((x) => [x.key, x.name])).toEqual([[K1, 'inserts x']]);
        expect(res.source).toBe('range');
      }
      // The same answer gives the same object (stable props).
      expect(
        mergeRuns(
          [blankPart('A'), { ref: 'B', legendFormat: 'inserts {{job}}', run: r, blank: false }],
          null,
        ).outcome,
      ).toBe(m.outcome);
      // Without a legend name of its own: its run, with only its ref on the outcome (#421).
      const plain = mergeRuns(
        [blankPart('A'), { ref: 'B', legendFormat: null, run: r, blank: false }],
        'p',
      );
      expect(plain).toEqual({ ...r, outcome: { ...r.outcome, sources: plain.outcome?.sources } });
      expect(plain.outcome?.result).toBe(r.outcome?.result);
    });

    it('two live refs: a scalar or string is left out, the series overlaid', () => {
      for (const o of [scalarOutcome(), stringOutcome()]) {
        const m = mergeRuns(
          [
            { ref: 'A', legendFormat: null, run: run(o), blank: false },
            {
              ref: 'B',
              legendFormat: 'b',
              run: run(outcome('b', [ser(K1, {}, [1])])),
              blank: false,
            },
          ],
          null,
        );
        const res = m.outcome?.result;
        expect(res?.kind === 'series' ? res.series.map((x) => x.name) : null).toEqual(['b']);
      }
    });
  });

  it('the first blocked or failed ref is shown; no outcome until every ref has one', () => {
    const a = run(outcome('a', [ser(K1, {}, [1])]));
    const failed = run(null, { error: new Error('boom') });
    const partA = { ref: 'A' as const, legendFormat: null, run: a, blank: false };
    const partB = { ref: 'B' as const, legendFormat: null, run: failed, blank: false };
    expect(mergeRuns([partA, partB], null)).toBe(failed);
    const loading = run(null, { fetching: true });
    const m = mergeRuns([partA, { ...partB, run: loading }], null);
    expect(m.outcome).toBeNull();
    expect(m.fetching).toBe(true);
    const b = run(outcome('b', [ser(K2, {}, [2])]));
    const both = mergeRuns([partA, { ...partB, run: b }], null);
    expect(both.outcome?.result.kind).toBe('series');
    if (both.outcome?.result.kind === 'series') expect(both.outcome.result.series).toHaveLength(2);
  });

  // Review r1 #1: an Auto panel of LogQL refs runs each ref on the stream path (the probe).
  describe('LogQL Auto refs', () => {
    const state = (phase: LogPagerState['phase'], series: SeriesFrame[] = []): LogPagerState =>
      ({
        version: 1,
        phase,
        series:
          phase === 'series'
            ? {
                kind: 'series',
                startMs: 0,
                endMs: 2000,
                stepMs: 1000,
                series,
                completeness: EMPTY_COMPLETENESS,
              }
            : null,
        planned: null,
        completeness: EMPTY_COMPLETENESS,
      }) as unknown as LogPagerState;
    const stream = (st: LogPagerState): PanelStream => ({
      pager: {} as LogPager,
      state: st,
      wrap: false,
      rowLabels: [],
      level: 'tag',
      setWrap: () => undefined,
      minimap: true,
      setMinimap: () => undefined,
      prettify: false,
      setPrettify: () => undefined,
      dedupe: 'off',
      setDedupe: () => undefined,
      mode: 'lines',
      setMode: () => undefined,
      patternBaseline: '7d',
      setPatternBaseline: () => undefined,
      patternsApi: { queryPatterns: () => Promise.reject(new Error('no patterns')) },
      setDirection: () => undefined,
      rerun: () => undefined,
    });
    const part = (ref: 'A' | 'B', st: LogPagerState) => ({
      ref,
      legendFormat: null,
      run: run(null, { stream: stream(st) }),
      blank: false,
    });

    it('two metric answers are one line of both refs', () => {
      const m = mergeRuns(
        [
          part('A', state('series', [ser(K1, { app: 'api' }, [1, 2])])),
          part('B', state('series', [ser(K2, { app: 'web' }, [3, 4])])),
        ],
        null,
      );
      expect(m.stream).toBeNull();
      expect(m.outcome?.logKind).toBe('series');
      const v = panelView(m, { kind: 'auto' }, 'Logs');
      expect(v.kind).toBe('frame');
      if (v.kind === 'frame') {
        expect(v.vis).toBe('line');
        expect(v.result.kind === 'series' ? v.result.series.length : 0).toBe(2);
      }
    });

    it('one live ref: log lines and a pending probe stay its run; a metric answer takes its name', () => {
      const blank = {
        ref: 'A' as const,
        legendFormat: null,
        run: run(null, { blocked: 'empty' }),
        blank: true,
      };
      for (const st of [state('streams'), state('pending')]) {
        const r = run(null, { stream: stream(st) });
        expect(
          mergeRuns([blank, { ref: 'B', legendFormat: 'n', run: r, blank: false }], null),
        ).toBe(r);
      }
      const m = mergeRuns(
        [
          blank,
          {
            ...part('B', state('series', [ser(K1, { app: 'api' }, [1])])),
            legendFormat: 'n {{app}}',
          },
        ],
        null,
      );
      const v = panelView(m, { kind: 'auto' }, 'Logs');
      expect(
        v.kind === 'frame' && v.result.kind === 'series'
          ? v.result.series.map((x) => x.name)
          : null,
      ).toEqual(['n api']);
    });

    it('until every ref answers: loading; a log-lines answer: a message', () => {
      const pending = mergeRuns(
        [part('A', state('series', [ser(K1, {}, [1])])), part('B', state('pending'))],
        null,
      );
      expect(pending.stream).toBeNull();
      expect(pending.outcome).toBeNull();
      expect(panelView(pending, { kind: 'auto' }, 'Logs').kind).toBe('loading');
      const lines = mergeRuns(
        [part('A', state('series', [ser(K1, {}, [1])])), part('B', state('streams'))],
        null,
      );
      expect(lines.blocked).toBe('logLines');
      const v = panelView(lines, { kind: 'auto' }, 'Logs');
      expect(v.kind === 'message' ? v.text : '').toBe(
        'Log lines cannot be shown with other queries: use metric queries, such as count_over_time',
      );
    });
  });
});

// unit:field-config (#421; T28-002, T22-017): each field's producing ref and rate, for the query
// matcher and the per-field rate of an override's unit.
describe('unit:field-config sources', () => {
  const blankRun = run(null, { blocked: 'empty', ready: false });
  const rated = (o: PanelOutcome, rateApplied: boolean): PanelOutcome => ({
    ...o,
    planned: { ...o.planned, rateApplied },
  });
  const queryCounts = (r: PanelRun): readonly number[] => {
    const o = r.outcome;
    if (o === null) throw new Error('no outcome');
    const sources: FieldSources = o.sources ?? {
      all: { ref: 'A', rateApplied: o.planned.rateApplied },
    };
    return overrideMatchCounts(
      {
        kind: 'line',
        fields: {
          overrides: [
            { match: { by: 'query', ref: 'B' }, set: { decimals: 1 } },
            { match: { by: 'query', ref: 'A' }, set: { decimals: 2 } },
          ],
        },
      },
      lineFieldInfos(o.result, null, sources),
    );
  };

  it('one live B: its ref and rate on every field (series and scalar)', () => {
    for (const rate of [true, false]) {
      const b = run(rated(outcome('b', [ser(K1, { job: 'x' }, [1, 2])]), rate));
      const parts: RunPart[] = [
        { ref: 'A', legendFormat: null, run: blankRun, blank: true },
        { ref: 'B', legendFormat: null, run: b, blank: false },
      ];
      const m = mergeRuns(parts, null);
      expect(m.outcome?.sources?.all).toEqual({ ref: 'B', rateApplied: rate });
      expect(queryCounts(m)).toEqual([1, 0]);
    }
    const scalar = run({
      key: ['s'],
      planned: { ...PLANNED, rateApplied: true },
      result: {
        kind: 'scalar',
        scalar: { value: 7, timestampMs: 1000 },
        completeness: EMPTY_COMPLETENESS,
      },
    });
    const m = mergeRuns(
      [
        { ref: 'A', legendFormat: null, run: blankRun, blank: true },
        { ref: 'B', legendFormat: 'n', run: scalar, blank: false },
      ],
      null,
    );
    expect(m.outcome?.sources?.all).toEqual({ ref: 'B', rateApplied: true });
    expect(queryCounts(m)).toEqual([1, 0]);
  });

  it('a merge: each key from its own part, in either order', () => {
    const a = rated(outcome('a', [ser(K1, { job: 'a' }, [1])]), true);
    const b = rated(outcome('b', [ser(K2, { job: 'b' }, [2])]), false);
    for (const order of [
      ['A', 'B'],
      ['B', 'A'],
    ] as const) {
      const parts: RunPart[] = order.map((ref) => ({
        ref,
        legendFormat: null,
        run: run(ref === 'A' ? a : b),
        blank: false,
      }));
      const m = mergeRuns(parts, null);
      const s = m.outcome?.sources;
      if (s === undefined) throw new Error('no sources');
      expect(sourceOf(s, refKey('A', K1))).toEqual({ ref: 'A', rateApplied: true });
      expect(sourceOf(s, refKey('B', K2))).toEqual({ ref: 'B', rateApplied: false });
      expect(queryCounts(m)).toEqual([1, 1]);
    }
  });
});

describe('unit:value-first (refs, #828)', () => {
  const ref = (r: 'A' | 'B', baseline: PanelOutcome['baseline']): RunPart => ({
    ref: r,
    legendFormat: null,
    run: run({
      ...outcome(r, [ser(K1, {}, [1])]),
      ...(baseline === undefined ? {} : { baseline }),
    }),
    blank: false,
  });
  const base = outcome('b', [ser(K1, {}, [2])]).result;

  it('the comparison is out while one is, there with all, and failed with one', () => {
    const merged = (a: PanelOutcome['baseline'], b: PanelOutcome['baseline']) =>
      mergeRuns([ref('A', a), ref('B', b)], null).outcome?.baseline;
    expect(merged(base, 'pending')).toBe('pending');
    expect(merged('pending', 'pending')).toBe('pending');
    expect(merged(base, base)).toMatchObject({ kind: 'series' });
    expect(merged('pending', 'failed')).toBe('failed');
    expect(merged('pending', undefined)).toBe('failed');
  });
});

describe('an empty answer of several queries (#888)', () => {
  const part = (
    ref: 'A' | 'B',
    o: PanelOutcome | null,
    extra: Partial<PanelRun> = {},
  ): RunPart => ({
    ref,
    legendFormat: null,
    run: run(o, extra),
    blank: false,
  });
  const view = (...parts: RunPart[]) => panelView(mergeRuns(parts, null), { kind: 'line' }, 'T');
  const A = outcome('a', []);
  const B = outcome('b', []);

  it('single values are answers, though the overlay leaves them out: not "No data"', () => {
    const single = (tag: string): PanelOutcome => ({
      ...outcome(tag, []),
      result: {
        kind: 'scalar',
        scalar: { value: 3, timestampMs: 1 },
        completeness: EMPTY_COMPLETENESS,
      },
    });
    const both = [part('A', single('a')), part('B', single('b'))];
    expect(view(...both)).toMatchObject({ kind: 'message', state: 'notSeries' });
    expect(view(part('A', A), part('B', single('b')))).toMatchObject({ state: 'notSeries' });
    // A table joins the queries' own answers, single values too.
    expect(panelView(mergeRuns(both, null), { kind: 'table' }, 'T')).toEqual({ kind: 'table' });
  });

  it('no data once every query has a whole answer; Loading before', () => {
    expect(view(part('A', A), part('B', B))).toMatchObject({ state: 'noData' });
    expect(view(part('A', A), part('B', null))).toEqual({ kind: 'loading' });
    expect(view(part('A', A), part('B', { ...B, partial: true }))).toEqual({ kind: 'loading' });
    expect(view(part('A', A), part('B', B, { moved: true }))).toEqual({ kind: 'loading' });
    const some = outcome('b', [ser('00000000000000b1', { a: 'b' }, [1, 2])]);
    expect(view(part('A', { ...A, partial: true }), part('B', some))).toMatchObject({
      kind: 'frame',
    });
  });
});

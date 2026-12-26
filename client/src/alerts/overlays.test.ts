/**
 * The chart's alert model of a board line panel (#526 part B §4.2; ALR-092, ALR-093, T27-009 (c)):
 * lines and chips of threshold and range rules (8 drawn, the rest counted), the lanes (three rules,
 * then the "+n" fold of the worst state), each span's firing count, the firing tint and the range
 * areas the renderer draws behind the series, and the problem series of `problem: 'exact'` rules.
 */
import { describe, expect, it } from 'vitest';
import type { AlertRuleOverlay } from '../api/types';
import { mergeRuns } from '../boards/mergeRuns';
import type { PanelOutcome } from '../boards/panelRun';
import type { PanelRun } from '../boards/usePanelRun';
import type { FrameData, SeriesFrame } from '../data/frames';
import type { AlertPaint, VisSpec } from '../engine/api';
import { formatValue } from '../i18n/format';
import { EMPTY_COMPLETENESS } from '../test/histogramFixtures';
import { panelRule } from '../test/overlayFixtures';
import { fromRange } from '../vis/autovis';
import { alertedSpec, alertModel, foldLane, ruleRef, sumsOf } from './overlays';
import { outcomeProblems, problemSeriesKeys } from './problemKeys';

const at = (h: number, m: number, s = 0): number => Date.UTC(2026, 10, 19, h, m, s);
const secs = (v: number): string => formatValue(v, { kind: 'time', base: 's' });
const firing = (from: number, to: number | null): AlertRuleOverlay['spans'][number] => ({
  from,
  to,
  clipped: false,
  state: 'firing',
});

describe('alertModel lines', () => {
  it('(a) 9 threshold rules: 8 lines in rule order, 1 more, the condition chip', () => {
    const rules = Array.from({ length: 9 }, (_, i) =>
      panelRule({ uid: `r-${String(i)}`, title: `rule ${String(i)}` }),
    );
    const m = alertModel(rules, secs, null);
    expect(m).not.toBeNull();
    expect(m?.lines).toHaveLength(8);
    expect(m?.moreLines).toBe(1);
    expect(m?.lines[0]).toEqual({
      rule: 'r-0',
      health: 'degraded',
      op: 'above',
      values: [1.5],
      chip: '⚠ SEV2 > 1.5 s · 5m',
      now: false,
    });
    expect(m?.lines.map((l) => l.rule)).toEqual(rules.slice(0, 8).map((r) => r.rule.uid));
  });

  it('(b) ranges draw lines and areas; change and noData rules draw none', () => {
    const rules = [
      panelRule({
        uid: 'in',
        title: 'a',
        kind: 'range',
        condition: { type: 'range', ref: 'A', op: 'inside', low: 0.4, high: 1.6 },
      }),
      panelRule({
        uid: 'out',
        title: 'b',
        kind: 'range',
        condition: { type: 'range', ref: 'A', op: 'outside', low: 0.4, high: 1.6 },
      }),
      panelRule({
        uid: 'ch',
        title: 'c',
        kind: 'change',
        condition: { type: 'change', ref: 'A', op: 'increase', by: 10, byMode: 'percent' },
      }),
      panelRule({
        uid: 'nd',
        title: 'd',
        kind: 'noData',
        condition: { type: 'noData', ref: 'A', over: '10m' },
      }),
    ];
    const m = alertModel(rules, secs, null);
    expect(m?.lines.map((l) => [l.rule, l.op, l.values])).toEqual([
      ['in', 'inside', [0.4, 1.6]],
      ['out', 'outside', [0.4, 1.6]],
    ]);
    expect(m?.moreLines).toBe(0);
    expect(m?.underlay.areas).toEqual([
      { lo: 0.4, hi: 1.6, state: 'degraded' },
      { lo: null, hi: 0.4, state: 'degraded' },
      { lo: 1.6, hi: null, state: 'degraded' },
    ]);
  });

  it('no rules: no model', () => {
    expect(alertModel([], secs, null)).toBeNull();
  });
});

describe('alertModel lanes and fold', () => {
  const named = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      panelRule({ uid: `r-${String(i)}`, title: `rule ${String(i)}` }),
    );

  it('(a) 5 rules, the last two idle: 3 lanes and the fold of 2 with no spans', () => {
    const m = alertModel(named(5), secs, null);
    expect(m?.lanes.map((l) => l.id)).toEqual(['r-0', 'r-1', 'r-2', 'fold']);
    expect(m?.lanes[3]?.folded).toBe(2);
    expect(m?.lanes[3]?.foldTitles).toEqual(['rule 3', 'rule 4']);
    expect(m?.lanes[3]?.spans).toEqual([]);
    expect(m?.underlay.laneRows).toBe(4);
  });

  it('(b) 4 rules: 3 lanes and "+1"', () => {
    const m = alertModel(named(4), secs, null);
    expect(m?.lanes).toHaveLength(4);
    expect(m?.lanes[3]?.id).toBe('fold');
    expect(m?.lanes[3]?.folded).toBe(1);
  });

  it('(c) overlapping folded spans: the worse severity wins the overlap', () => {
    const sev1 = panelRule({
      uid: 's1',
      title: 'sev1',
      severity: 'SEV1',
      spans: [firing(at(12, 10), at(12, 40))],
    });
    const sev4 = panelRule({
      uid: 's4',
      title: 'sev4',
      severity: 'SEV4',
      spans: [firing(at(12, 20), at(12, 30))],
    });
    const lane = foldLane([sev4, sev1]);
    const over = lane.spans.find(
      (s) => s.fromMs <= at(12, 25) && (s.toMs ?? Infinity) > at(12, 25),
    );
    expect(over?.rule).toBe('s1');
    expect(over?.health).toBe('failing');
    expect(lane.spans.every((s) => s.rule === 's1')).toBe(true);
  });

  it('(d) a folded rule resumes after a worse one, its own span kept as the source', () => {
    const a = panelRule({
      uid: 'a',
      title: 'A',
      severity: 'SEV3',
      spans: [firing(at(12, 10), null)],
    });
    const b = panelRule({
      uid: 'b',
      title: 'B',
      severity: 'SEV1',
      spans: [firing(at(12, 20), at(12, 30))],
    });
    const lane = foldLane([a, b]);
    expect(lane.spans.map((s) => [s.rule, s.fromMs, s.toMs])).toEqual([
      ['a', at(12, 10), at(12, 20)],
      ['b', at(12, 20), at(12, 30)],
      ['a', at(12, 30), null],
    ]);
    expect(lane.spans[2]?.src).toEqual({ fromMs: at(12, 10), toMs: null, clipped: false });
  });
});

describe('alertModel n and tint', () => {
  const x = panelRule({
    uid: 'x',
    title: 'x',
    spans: [firing(at(12, 22), at(12, 31)), firing(at(12, 40), null)],
    steps: [
      { at: at(12, 22), n: 1 },
      { at: at(12, 31), n: 0 },
      { at: at(12, 40), n: 1 },
      { at: at(12, 45), n: 3 },
    ],
  });
  const y = panelRule({
    uid: 'y',
    title: 'y',
    spans: [firing(at(12, 50), at(12, 55))],
    steps: [
      { at: at(12, 48), n: 2 },
      { at: at(12, 52), n: 4 },
    ],
  });
  const z = panelRule({
    uid: 'z',
    title: 'z',
    spans: [firing(at(12, 5), at(12, 10))],
    steps: [{ at: at(12, 5), n: null }],
  });

  it('each span counts the step in effect: the start step of a closed span, the latest of an open one', () => {
    const m = alertModel([x, y, z], secs, null);
    const lane = (uid: string) => m?.lanes.find((l) => l.id === uid);
    expect(lane('x')?.spans.map((s) => s.n)).toEqual([1, 3]);
    expect(lane('y')?.spans.map((s) => s.n)).toEqual([4]);
    expect(lane('z')?.spans.map((s) => s.n)).toEqual([null]);
    expect(m?.underlay.laneRows).toBe(m?.lanes.length);
  });

  it('the tint: each firing interval, the open one to the edge', () => {
    const m = alertModel([x], secs, null);
    expect(m?.underlay.tint).toEqual([
      { fromMs: at(12, 22), toMs: at(12, 31), state: 'degraded' },
      { fromMs: at(12, 40), toMs: null, state: 'degraded' },
    ]);
    expect(m?.lanes[0]?.marks).toEqual([]);
  });

  it('the tint takes the worst severity at each instant and joins equal neighbours', () => {
    const w = panelRule({
      uid: 'w',
      title: 'w',
      severity: 'SEV1',
      spans: [firing(at(12, 25), at(12, 28))],
    });
    const m = alertModel([x, w], secs, null);
    expect(m?.underlay.tint).toEqual([
      { fromMs: at(12, 22), toMs: at(12, 25), state: 'degraded' },
      { fromMs: at(12, 25), toMs: at(12, 28), state: 'failing' },
      { fromMs: at(12, 28), toMs: at(12, 31), state: 'degraded' },
      { fromMs: at(12, 40), toMs: null, state: 'degraded' },
    ]);
  });
});

const ser = (key: string): SeriesFrame => ({
  key,
  labels: { k: key },
  timestamps: Float64Array.from([0, 1000]),
  values: Float64Array.from([1, 2]),
});

function outcome(tag: string, keys: readonly string[]): PanelOutcome {
  return {
    key: ['data', 'panel', 'demo', 'p-1', tag],
    planned: {
      query: tag,
      expanded: tag,
      bytes: 1,
      valueType: 'vector',
      rateCandidate: false,
      rateApplied: false,
      histogram: false,
    },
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

describe('alertModel noted rules (#647)', () => {
  const NOTE = 'Threshold on query C';
  // r-1 is noted with problem keys and a firing span; r-5 is noted and folded.
  const rules = Array.from({ length: 10 }, (_, i) =>
    panelRule({
      uid: `r-${String(i)}`,
      title: `rule ${String(i)}`,
      problem: i <= 1 ? 'exact' : 'unknown',
      problemKeys: i <= 1 ? ['raw'] : [],
      spans: i === 1 || i === 5 ? [firing(at(12, 10 * (i === 1 ? 1 : 3)), at(12, 50))] : [],
    }),
  );
  const noteOf = (r: { readonly rule: AlertRuleOverlay }): string | null =>
    r.rule.uid === 'r-1' || r.rule.uid === 'r-5' ? NOTE : null;
  const m = alertModel(rules, secs, (rule) => [`k-${rule.uid}`], noteOf);

  it('no line and not counted in moreLines; no problem keys', () => {
    expect(m?.lines.map((l) => l.rule)).toEqual([
      'r-0',
      'r-2',
      'r-3',
      'r-4',
      'r-6',
      'r-7',
      'r-8',
      'r-9',
    ]);
    expect(m?.moreLines).toBe(0);
    expect(m?.problemKeys).toEqual(['k-r-0']);
    expect(m?.underlay.problem).toEqual(['k-r-0']);
  });

  it('lanes, marks and tint kept; the note on its spans and fold pieces', () => {
    expect(m?.lanes.map((l) => l.id)).toEqual(['r-0', 'r-1', 'r-2', 'fold']);
    expect(m?.lanes[1]?.spans.map((x) => x.note)).toEqual([NOTE]);
    expect(m?.lanes[0]?.spans).toEqual([]);
    const fold = m?.lanes[3]?.spans ?? [];
    expect(fold.map((x) => [x.rule, x.note])).toEqual([['r-5', NOTE]]);
    expect(m?.underlay.tint).toEqual([{ fromMs: at(12, 10), toMs: at(12, 50), state: 'degraded' }]);
    // Without noteOf (a board panel) every span says nothing and every rule has its line.
    const plain = alertModel(rules, secs, null);
    expect(plain?.lanes.flatMap((l) => l.spans).every((x) => x.note === null)).toBe(true);
    expect(plain?.lines).toHaveLength(8);
    expect(plain?.moreLines).toBe(2);
  });
});

describe('problem keys', () => {
  const K1 = '00000000000000a1';
  const K2 = '00000000000000b2';
  const merged = (): PanelOutcome => {
    const r = mergeRuns(
      [
        { ref: 'A', legendFormat: null, run: run(outcome('a', [K1])), blank: false },
        { ref: 'B', legendFormat: null, run: run(outcome('b', [K1, K2])), blank: false },
      ],
      null,
    );
    if (r.outcome === null) throw new Error('no outcome');
    return r.outcome;
  };

  it("an exact rule on B: B's displayed keys only; unknown: none; the data never reordered", () => {
    const o = merged();
    const before = o.result.kind === 'series' ? o.result.series.map((s) => s.key) : [];
    const onB = panelRule({
      uid: 'b',
      condition: { type: 'threshold', ref: 'B', op: 'above', value: 1.5 },
      queryRefs: ['B'],
      problem: 'exact',
      problemKeys: [K2],
    });
    const m = alertModel([onB], secs, outcomeProblems(o));
    // B's displayed key of K2 (the merge's key, part A's `problemSeriesKeys`).
    expect(m?.underlay.problem).toEqual(problemSeriesKeys(o, 'B', new Set([K2])));
    expect(m?.problemKeys).toEqual(m?.underlay.problem);
    expect(m?.underlay.problem).toHaveLength(1);
    const unknown = panelRule({ uid: 'u', problem: 'unknown', problemKeys: [K1] });
    expect(alertModel([unknown], secs, outcomeProblems(o))?.underlay.problem).toEqual([]);
    const after = o.result.kind === 'series' ? o.result.series.map((s) => s.key) : [];
    expect(after).toEqual(before);
  });

  it('ruleRef: the condition ref, else the single query ref, else none', () => {
    const r = (over: Partial<AlertRuleOverlay>) => panelRule(over).rule;
    expect(ruleRef(r({}))).toBe('A');
    expect(ruleRef(r({ condition: { type: 'threshold', op: 'above', value: 1 } }))).toBe('A');
    expect(
      ruleRef(
        r({ condition: { type: 'threshold', op: 'above', value: 1 }, queryRefs: ['A', 'B'] }),
      ),
    ).toBeNull();
  });

  it('truncated: any rule hit a cap', () => {
    expect(alertModel([panelRule({ truncated: true })], secs, null)?.truncated).toBe(true);
    expect(alertModel([panelRule()], secs, null)?.truncated).toBe(false);
  });
});

// #856: one place that says what each kind draws of the alerts.
describe('alertedSpec', () => {
  const base = { title: 'T', unit: { kind: 'none' } } as const;
  const bars: VisSpec = {
    ...base,
    kind: 'bars',
    stacking: 'normal',
    categoryLabel: '',
    categoryOrder: [],
  };
  const spec = {
    line: { ...base, kind: 'line' },
    bars,
    heatmap: { ...base, kind: 'heatmap', countUnit: base.unit },
    stateTimeline: {
      ...base,
      kind: 'stateTimeline',
      mappings: [],
      showValues: 'auto',
      rowHeight: 0.9,
      perPage: 20,
    },
    stat: { ...base, kind: 'stat' },
  } as const satisfies Record<string, VisSpec>;
  const paint: AlertPaint = {
    tint: [{ fromMs: 1, toMs: 2, state: 'failing' }],
    areas: [{ lo: 1, hi: 2, state: 'watch' }],
    laneRows: 2,
    problem: ['k'],
  };

  it.each([
    ['line', false, paint],
    ['bars', false, { ...paint, problem: [] }],
    ['bars', true, { ...paint, problem: [], areas: [] }],
    ['heatmap', false, { ...paint, problem: [], areas: [] }],
    ['stateTimeline', false, { ...paint, problem: [], areas: [], tint: [] }],
  ] as const)('%s (sums: %s): what it draws', (kind, sums, alerts) => {
    expect(alertedSpec(spec[kind], paint, sums)).toEqual({ ...spec[kind], alerts });
  });

  it('gives the same object to a kind without a time axis, and without alerts', () => {
    expect(alertedSpec(spec.stat, paint, false)).toBe(spec.stat);
    for (const s of Object.values(spec)) expect(alertedSpec(s, undefined, false)).toBe(s);
  });

  it('sums are stacked bars and counts of log lines', () => {
    const one = { key: 'k', labels: {}, timestamps: new Float64Array(0), values: new Float64Array(0) }; // prettier-ignore
    const data = (n: number): FrameData => ({ kind: 'series', series: Array(n).fill(one) as SeriesFrame[] }); // prettier-ignore
    expect(sumsOf(bars, data(1))).toBe(false);
    expect(sumsOf(bars, null)).toBe(false);
    expect(sumsOf(bars, data(2))).toBe(true);
    expect(sumsOf({ ...bars, counts: true }, data(1))).toBe(true);
    expect(sumsOf(spec.line, data(2))).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import type { InstantResult, PlannedQuery, RangeResult, VolumeResult } from '../data/decode';
import type { SeriesFrame } from '../data/frames';
import { EMPTY_COMPLETENESS, fixture, H1, N } from '../test/histogramFixtures';
import { BY_VERSION, byVersion, fkey, threeKeys } from '../test/categoryFixtures';
import {
  autoVis,
  chooseVis,
  EXPLORE_VIS,
  fromInstant,
  fromRange,
  SHIPPED_VIS,
  type AutoKind,
  type ExploreResult,
} from './autovis';

const PLANNED: PlannedQuery = {
  query: 'q',
  expanded: 'q',
  bytes: 1,
  valueType: 'vector',
  rateCandidate: false,
  rateApplied: false,
  histogram: false,
};

function range(series: readonly SeriesFrame[], stepMs = 5000): RangeResult {
  return {
    planned: PLANNED,
    startMs: 0,
    endMs: 10_000,
    stepMs,
    series,
    completeness: EMPTY_COMPLETENESS,
  };
}

function instant(series: readonly SeriesFrame[], resultType: 'vector' | 'matrix' = 'vector') {
  const r: InstantResult = {
    planned: PLANNED,
    kind: 'series',
    resultType,
    series,
    atMs: 0,
    completeness: EMPTY_COMPLETENESS,
  };
  return r;
}

const one = (ts: readonly number[], vs: readonly number[]) =>
  fixture([{ labels: { __name__: 'm' }, values: vs }], ts);
const two = () =>
  fixture(
    [
      { labels: { job: 'a' }, values: [1, 2, 3] },
      { labels: { job: 'b' }, values: [4, 5, 6] },
    ],
    [0, 5000, 10_000],
  );

const NO = { histogram: false, rateApplied: false };
const S = { histogram: true, rateApplied: false };

describe('unit:autovis-table', () => {
  it('rule 5: a bucket result with the histogram flag is a heatmap', () => {
    expect(autoVis({ ...S, result: fromRange(range(H1())) })).toEqual({ vis: 'heatmap', rule: 5 });
  });

  it('5 needs le: series without le fall through to line', () => {
    expect(autoVis({ ...S, result: fromRange(range(two())) })).toEqual({ vis: 'line', rule: 14 });
  });

  it('rule 6: a rate the page applied is a line', () => {
    expect(
      autoVis({ histogram: false, rateApplied: true, result: fromRange(range(two())) }),
    ).toEqual({ vis: 'line', rule: 6 });
  });

  it('5 before 6', () => {
    expect(autoVis({ histogram: true, rateApplied: true, result: fromRange(range(H1())) })).toEqual(
      { vis: 'heatmap', rule: 5 },
    );
  });

  it('rule 7: a scalar, or an instant result of one series with one point, is a stat', () => {
    const s1: InstantResult = {
      planned: PLANNED,
      kind: 'scalar',
      scalar: { value: Infinity, timestampMs: 0 },
      atMs: 0,
      completeness: EMPTY_COMPLETENESS,
    };
    const s2 = instant(one([0], [4]));
    const s3 = instant(one([0], [N]));
    for (const r of [s1, s2, s3]) {
      expect(autoVis({ ...S, result: fromInstant(r) })).toEqual({ vis: 'stat', rule: 7 });
    }
  });

  it('a range result is never a stat; nor an instant result of 0, 2 series or 3 points', () => {
    const results: ExploreResult[] = [
      fromRange(range(one([0, 5000, 10_000], [N, 4, N]))),
      fromRange(range(one([0], [4]))),
      fromRange(range(one([0, 5000, 10_000], [N, N, N]))),
      fromRange(range([])),
      fromInstant(
        instant(
          fixture(
            [
              { labels: { job: 'a' }, values: [1] },
              { labels: { job: 'b' }, values: [2] },
            ],
            [0],
          ),
        ),
      ),
      fromInstant(instant(one([0, 5000, 10_000], [1, 2, 3]), 'matrix')),
    ];
    results.forEach((result, i) => {
      expect(autoVis({ ...S, result }), `L${String(i + 1)}`).toEqual({ vis: 'line', rule: 14 });
    });
  });

  it('override: the vis parameter wins; auto takes the rule; a string has no vis', () => {
    expect(chooseVis('bars', { vis: 'heatmap', rule: 5 })).toBe('bars');
    expect(chooseVis('auto', { vis: 'heatmap', rule: 5 })).toBe('heatmap');
    const str: InstantResult = {
      planned: PLANNED,
      kind: 'string',
      value: 'x',
      timestampMs: 0,
      atMs: 0,
      completeness: EMPTY_COMPLETENESS,
    };
    expect(autoVis({ ...NO, result: fromInstant(str) })).toEqual({ vis: null, rule: null });
  });

  it('result adapters', () => {
    const r = fromRange(range(two(), 5000));
    expect(r).toMatchObject({ kind: 'series', source: 'range', stepMs: 5000 });
    expect(r.kind === 'series' ? r.series : []).toHaveLength(2);
    expect(fromInstant(instant(two()))).toMatchObject({
      kind: 'series',
      source: 'instant',
      stepMs: null,
    });
    expect(
      fromInstant({
        planned: PLANNED,
        kind: 'scalar',
        scalar: { value: 1, timestampMs: 2 },
        atMs: 2,
        completeness: EMPTY_COMPLETENESS,
      }),
    ).toEqual({
      kind: 'scalar',
      scalar: { value: 1, timestampMs: 2 },
      completeness: EMPTY_COMPLETENESS,
    });
    expect(
      fromInstant({
        planned: PLANNED,
        kind: 'string',
        value: 's',
        timestampMs: 2,
        atMs: 2,
        completeness: EMPTY_COMPLETENESS,
      }),
    ).toEqual({ kind: 'string', value: 's', completeness: EMPTY_COMPLETENESS });
  });
});

describe('unit:from-range-frame (plan #67)', () => {
  it('a volume result is a range frame', () => {
    const T0 = 1767225600000;
    const lvl = (l: string, v: number): SeriesFrame => ({
      key: l,
      labels: { level: l },
      timestamps: Float64Array.of(T0),
      values: Float64Array.of(v),
    });
    const VOL: VolumeResult = {
      startMs: T0,
      endMs: T0 + 3_600_000,
      stepMs: 1000,
      series: [lvl('error', 3), lvl('info', 5)],
      completeness: EMPTY_COMPLETENESS,
      planned: { query: '{app="x"}', expanded: '{app="x"}', bytes: 9, stepMs: 1000 },
    };
    expect(fromRange(VOL)).toEqual({
      kind: 'series',
      source: 'range',
      series: VOL.series,
      stepMs: 1000,
      completeness: EMPTY_COMPLETENESS,
    });
  });
});

describe('unit:autovis-table row 11 (#173 Part 2)', () => {
  const WITH_BAR = new Set([...SHIPPED_VIS, 'barchart' as const]);
  const keyed = (n: number, values: readonly number[]) =>
    Array.from({ length: n }, (_, i) => ({
      key: (i + 1).toString(16).padStart(16, '0'),
      labels: { version: `2.${String(i)}` },
      timestamps: new Float64Array(values.map((_, k) => k * 5000)),
      values: new Float64Array(values),
    }));
  const auto = (
    result: ExploreResult,
    o: { reducer?: boolean; histogram?: boolean; rate?: boolean } = {},
  ) =>
    autoVis({
      histogram: o.histogram ?? false,
      rateApplied: o.rate ?? false,
      result,
      ...(o.reducer === undefined ? {} : { reducer: o.reducer }),
      available: WITH_BAR,
    });

  it('instant categories are a bar chart', () => {
    expect(auto(byVersion())).toEqual({ vis: 'barchart', rule: 11 });
    expect(auto(threeKeys())).toEqual({ vis: 'barchart', rule: 11 });
  });

  it('a range result needs an explicit reducer', () => {
    const r = fromRange(range(keyed(5, [1, 2, 3])));
    expect(auto(r, { reducer: true })).toEqual({ vis: 'barchart', rule: 11 });
    expect(auto(r)).toEqual({ vis: 'line', rule: 14 });
    const oneSample = fromRange(range(keyed(5, [1])));
    expect(auto(oneSample)).toEqual({ vis: 'line', rule: 14 });
  });

  it('rows 5 and 6 come first; more than 50 series is a line', () => {
    expect(auto(fromRange(range(H1())), { reducer: true, histogram: true })).toEqual({
      vis: 'heatmap',
      rule: 5,
    });
    expect(auto(fromRange(range(keyed(5, [1, 2, 3]))), { reducer: true, rate: true })).toEqual({
      vis: 'line',
      rule: 6,
    });
    expect(auto(fromInstant(instant(keyed(51, [1]))))).toEqual({ vis: 'line', rule: 14 });
  });

  it('the default set has no bar chart', () => {
    expect(autoVis({ ...NO, result: fromInstant(instant(keyed(2, [1]))) })).toEqual({
      vis: 'line',
      rule: 14,
    });
    expect(SHIPPED_VIS.has('barchart')).toBe(false);
  });
});

describe('unit:autovis-table (surfaces, #173 Part 3b)', () => {
  it('Explore passes EXPLORE_VIS: row 11 fires for an instant answer, not for a bare range', () => {
    expect(EXPLORE_VIS.has('barchart')).toBe(true);
    for (const k of SHIPPED_VIS) expect(EXPLORE_VIS.has(k)).toBe(true);
    expect(autoVis({ ...NO, result: byVersion(), available: EXPLORE_VIS })).toEqual({
      vis: 'barchart',
      rule: 11,
    });
    const ranged = fromRange(
      range(
        BY_VERSION.map((v, i) => ({
          key: fkey(i + 1),
          labels: v.labels,
          timestamps: new Float64Array([0, 5000, 10000]),
          values: new Float64Array([v.value, v.value, v.value]),
        })),
      ),
    );
    expect(autoVis({ ...NO, result: ranged, available: EXPLORE_VIS })).toEqual({
      vis: 'line',
      rule: 14,
    });
  });
});

describe('unit:autovis-table row 9 (#170, T21-007)', () => {
  const E = { ...S, available: EXPLORE_VIS };
  it('row 9 picks the state timeline', () => {
    const up = fromRange(range(one([0, 5000, 10_000], [1, 0, 1])));
    expect(autoVis({ ...E, result: up })).toEqual({ vis: 'stateTimeline', rule: 9 });
    const three = fromRange(range(one([0, 5000, 10_000], [0, 1, 2])));
    expect(autoVis({ ...E, result: three })).toEqual({ vis: 'line', rule: 14 });
    const mappings = [0, 1, 2].map((value) => ({
      match: { kind: 'value' as const, value },
      text: String(value),
      colour: { role: 'series' as const, index: value },
    }));
    expect(autoVis({ ...E, result: three, mappings })).toEqual({ vis: 'stateTimeline', rule: 9 });
    expect(autoVis({ ...E, result: fromRange(range(H1())) })).toEqual({ vis: 'heatmap', rule: 5 });
    // Instant results never match row 9; nor does a result with no finite value.
    const inst = fromInstant(instant(one([0, 5000, 10_000], [1, 0, 1]), 'matrix'));
    expect(autoVis({ ...E, result: inst }).vis).not.toBe('stateTimeline');
    const empty = fromRange(range(one([0, 5000, 10_000], [N, N, N])));
    expect(autoVis({ ...E, result: empty })).toEqual({ vis: 'line', rule: 14 });
    // The board's default set has no state timeline: a stored auto panel never switches (T22 §4.5).
    expect(autoVis({ ...S, result: up })).toEqual({ vis: 'line', rule: 14 });
  });
});

describe('unit:autovis-table row 13 (#413)', () => {
  const WITH_TABLE = new Set([...SHIPPED_VIS, 'table' as const]);
  const keyed = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      key: (i + 1).toString(16).padStart(16, '0'),
      labels: { host: `h-${String(i)}` },
      timestamps: new Float64Array([0]),
      values: new Float64Array([i]),
    }));
  const vector = (n: number) => fromInstant(instant(keyed(n)));

  it('an instant vector of 51 series is a table when the table is available', () => {
    expect(autoVis({ ...NO, result: vector(51), available: WITH_TABLE })).toEqual({
      vis: 'table',
      rule: 13,
    });
    expect(
      autoVis({
        ...NO,
        result: vector(51),
        available: new Set([...EXPLORE_VIS, 'table' as const]),
      }),
    ).toEqual({ vis: 'table', rule: 13 });
  });

  it('two instant refs are a table when the table is available', () => {
    const refs = [vector(3), vector(2)];
    expect(autoVis({ ...NO, result: vector(5), refs, available: WITH_TABLE })).toEqual({
      vis: 'table',
      rule: 13,
    });
    const ranged = [fromRange(range(keyed(3))), vector(2)];
    expect(autoVis({ ...NO, result: vector(5), refs: ranged, available: WITH_TABLE }).vis).toBe(
      'line',
    );
  });

  it('without the table: a line, or a bar chart from row 11', () => {
    expect(autoVis({ ...NO, result: vector(51) })).toEqual({ vis: 'line', rule: 14 });
    expect(autoVis({ ...NO, result: vector(51), available: EXPLORE_VIS })).toEqual({
      vis: 'line',
      rule: 14,
    });
    const refs = [vector(3), vector(2)];
    expect(autoVis({ ...NO, result: vector(5), refs, available: EXPLORE_VIS })).toEqual({
      vis: 'barchart',
      rule: 11,
    });
    expect((SHIPPED_VIS as ReadonlySet<string>).has('table')).toBe(false);
    expect((EXPLORE_VIS as ReadonlySet<string>).has('table')).toBe(false);
  });

  it('a single value is still a stat (row 7 first)', () => {
    expect(autoVis({ ...NO, result: vector(1), available: WITH_TABLE })).toEqual({
      vis: 'stat',
      rule: 7,
    });
  });
});

// unit:autovis-table row 7 (#430; T22-031, VIZ-039): a single value against a threshold or a
// target is a bullet where the caller's set has one; else a stat. Gauge is never automatic.
describe('unit:autovis-table row 7 (#430, T22-031)', () => {
  const scalar: InstantResult = {
    planned: PLANNED,
    kind: 'scalar',
    scalar: { value: 87, timestampMs: 0 },
    atMs: 0,
    completeness: EMPTY_COMPLETENESS,
  };
  const single = fromInstant(scalar);
  const vector = fromInstant(instant(one([0], [87])));
  const singles = [single, vector];
  const withBullet = new Set<AutoKind>([...SHIPPED_VIS, 'bullet']);

  it('with bullet available: a threshold → bullet, only a target → bullet, neither → stat', () => {
    for (const result of singles) {
      const at = { ...NO, result, available: withBullet };
      expect(autoVis({ ...at, thresholds: true })).toEqual({ vis: 'bullet', rule: 7 });
      expect(autoVis({ ...at, target: true })).toEqual({ vis: 'bullet', rule: 7 });
      expect(autoVis({ ...at, thresholds: true, target: true })).toEqual({
        vis: 'bullet',
        rule: 7,
      });
      expect(autoVis({ ...at })).toEqual({ vis: 'stat', rule: 7 });
      expect(autoVis({ ...at, thresholds: false, target: false })).toEqual({
        vis: 'stat',
        rule: 7,
      });
    }
  });

  it('without bullet: all three are a stat', () => {
    for (const result of singles) {
      for (const flags of [{ thresholds: true }, { target: true }, {}]) {
        expect(autoVis({ ...NO, result, ...flags })).toEqual({ vis: 'stat', rule: 7 });
        expect(autoVis({ ...NO, result, ...flags, available: SHIPPED_VIS })).toEqual({
          vis: 'stat',
          rule: 7,
        });
      }
    }
  });

  it('a board auto panel stored before the gauge version stays a stat (the default set)', () => {
    expect(SHIPPED_VIS.has('bullet' as never)).toBe(false);
    expect(autoVis({ ...NO, result: vector, thresholds: true, target: true })).toEqual({
      vis: 'stat',
      rule: 7,
    });
  });

  it('gauge is never automatic, and a range result is never a bullet', () => {
    const all = new Set<AutoKind>([...withBullet, 'gauge' as AutoKind]);
    const r = fromRange(range(one([0, 5000, 10000], [1, 2, 3])));
    expect(autoVis({ ...NO, result: r, available: all, thresholds: true })).toEqual({
      vis: 'line',
      rule: 14,
    });
    expect(autoVis({ ...NO, result: single, available: all, target: true }).vis).toBe('bullet');
  });
});

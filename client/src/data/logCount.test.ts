import { describe, expect, it } from 'vitest';
import { resolveStyle, stackedOf } from '../vis/style';
import { zeroNulls } from '../vis/interpolation';
import { decodeLogs } from '../api/http/logs';
import type { SeriesFrame } from './frames';
import cases from '../../../wire/fixtures/logql/line-counts.json?raw';
import { isLogCountQuery, onGrid, zeroWithoutLines } from './logCount';

describe('unit:logql-count-detect (T27-002, owner decision 2026-12-01)', () => {
  const counts = [
    'count_over_time({job="x"}[1m])',
    'rate({job="x"} |= "error" [5m])',
    'bytes_over_time({job="x"}[1m])',
    'bytes_rate({job="x"}[1m])',
    'sum(count_over_time({job="x"}[1m]))',
    'sum by (host) (count_over_time({job="clickhouse", group="pulsusdb", host=~"node-1|node-2"} [1m]))',
    'sum without (pod) (rate({job="x"} | json | status >= 500 [1m]))',
    'count(count_over_time({job="x"}[1m]))',
    'topk(5, sum by (host) (rate({job="x"}[1m])))',
    'bottomk(3, bytes_rate({job="x"}[1m]))',
    'max by (level) (count_over_time({job="x"} | logfmt | level != "info" [1m]))',
    'sort_desc(sum by (host) (count_over_time({job="x"}[1m])))',
    'sum(count_over_time({job="x"}[1m])) * 60',
    '60 * sum(rate({job="x"}[1m]))',
    'sum(count_over_time({job="x"}[1m])) or vector(0)',
    'sum by (host) (count_over_time({job="x"} |~ "unwrap|avg_over_time" [1m]))',
  ];
  it.each(counts)('a count of log lines: %s', (q) => {
    expect(isLogCountQuery(q)).toBe(true);
  });

  const others = [
    '{job="x"} |= "error"',
    '',
    'avg_over_time({job="x"} | unwrap latency [1m])',
    'sum by (host) (avg_over_time({job="x"} | logfmt | unwrap latency [1m]))',
    'quantile_over_time(0.99, {job="x"} | unwrap latency [1m])',
    'max_over_time({job="x"} | unwrap bytes(size) [1m])',
    'rate({job="x"} | unwrap bytes [1m])',
    'sum_over_time({job="x"} | unwrap n [1m])',
    'absent_over_time({job="x"}[1m])',
    'rate_counter({job="x"} | unwrap n [1m])',
    'sum(count_over_time({job="x"}[1m])) > 5',
    'sum(count_over_time({job="x"}[1m])) / sum(count_over_time({job="y"}[1m]))',
    'sum(rate({job="x"}[1m])) and sum(rate({job="y"}[1m]))',
    'unknown_fn(count_over_time({job="x"}[1m]))',
  ];
  it.each(others)('not a count of log lines: %s', (q) => {
    expect(isLogCountQuery(q)).toBe(false);
  });
});

describe('unit:log-counts (T16-003): the cases that the server reads too', () => {
  it('count, and zero without lines', () => {
    const fx = JSON.parse(cases) as { cases: { query: string; count: boolean; zero: boolean }[] };
    expect(fx.cases.length).toBeGreaterThan(400);
    for (const c of fx.cases) {
      const got = [isLogCountQuery(c.query), zeroWithoutLines(c.query)];
      expect(got, c.query).toEqual([c.count, c.zero]);
    }
  });
});

const series = (ts: number[], vs: number[]): SeriesFrame => ({
  key: '0123456789abcdef',
  labels: { host: 'a' },
  timestamps: Float64Array.from(ts),
  values: Float64Array.from(vs),
});

describe('unit:logql-count-grid (T27-002, owner decision 2026-12-01)', () => {
  it('a sparse count on the full grid, drawn as 0 where no sample: [–, 3, –, –, 5, –]', () => {
    const [s] = onGrid([series([10, 40], [3, 5])], 0, 50, 10);
    expect(Array.from(s?.timestamps ?? [])).toEqual([0, 10, 20, 30, 40, 50]);
    expect(Array.from(zeroNulls(s?.values ?? new Float64Array()))).toEqual([0, 3, 0, 0, 5, 0]);
  });

  it('a dense series is kept as it is; a NaN sample stays NaN', () => {
    const dense = series([0, 10, 20], [1, NaN, 2]);
    const [s] = onGrid([dense], 0, 20, 10);
    expect(s).toBe(dense);
  });

  it('a series with no samples is every grid point NaN', () => {
    const [s] = onGrid([series([], [])], 0, 20, 10);
    expect(Array.from(s?.timestamps ?? [])).toEqual([0, 10, 20]);
    expect(Array.from(s?.values ?? []).every(Number.isNaN)).toBe(true);
  });

  it('the default style of a count is nulls zero; an explicit nulls wins', () => {
    expect(resolveStyle(undefined, { mode: 'zero' }).nulls).toEqual({ mode: 'zero' });
    expect(resolveStyle({ nulls: 'gap' }, { mode: 'zero' }).nulls).toBeUndefined();
    expect(resolveStyle({ nulls: 'connect' }, { mode: 'zero' }).nulls).toEqual({
      mode: 'connect',
      belowMs: null,
    });
    expect(resolveStyle(undefined).nulls).toBeUndefined();
  });

  it('an explicit nulls gap keeps the gaps on the grid', () => {
    const grid = onGrid([series([10, 40], [3, 5])], 0, 50, 10);
    const drawn = stackedOf(grid, resolveStyle({ nulls: 'gap' }, { mode: 'zero' }));
    const v = Array.from(drawn.series[0]?.values ?? []);
    expect(v.map((x) => (Number.isNaN(x) ? null : x))).toEqual([null, 3, null, null, 5, null]);
    const zero = stackedOf(grid, resolveStyle(undefined, { mode: 'zero' }));
    expect(Array.from(zero.series[0]?.values ?? [])).toEqual([0, 3, 0, 0, 5, 0]);
  });
});

describe('unit:logql-count-decode (T27-002, owner decision 2026-12-01)', () => {
  const body = (query: string) => ({
    kind: 'series',
    planned: { query, expanded: query, bytes: 1, step_ms: 10 },
    start: 0,
    end: 50,
    step: 10,
    frames: [
      { key: '0123456789abcdef', labels: { host: 'a' }, timestamps: [10, 40], values: [3, 5] },
    ],
    completeness: { truncated: false, warnings: [], infos: [], query_id: 'q1', data_age_ms: 0 },
  });

  it('a count answer is on the full grid and marked', () => {
    const r = decodeLogs(body('sum by (host) (count_over_time({job="x"}[1m]))'));
    if (r.kind !== 'series') throw new Error('series');
    expect(r.countLike).toBe(true);
    expect(Array.from(r.series[0]?.timestamps ?? [])).toEqual([0, 10, 20, 30, 40, 50]);
  });

  it('an unwrap answer keeps its samples', () => {
    const r = decodeLogs(body('avg_over_time({job="x"} | unwrap n [1m])'));
    if (r.kind !== 'series') throw new Error('series');
    expect(r.countLike).toBeUndefined();
    expect(Array.from(r.series[0]?.timestamps ?? [])).toEqual([10, 40]);
  });
});

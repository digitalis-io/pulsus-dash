/**
 * Stat tiles, modes and the baseline delta (T22 §10.4, I2 #174): `unit:stat-defaults`,
 * `unit:stat-tiles`, `unit:stat-single-multi`, `unit:stat-single-value-multi` and
 * `unit:stat-delta`. T22 §10.1 names `reduce.test.ts` for `unit:stat-*`; the stat plan has its own
 * module, so its gates sit beside it.
 */
import { describe, expect, it } from 'vitest';
import type { VisOptions } from '../api/types';
import type { Completeness } from '../data/decode';
import type { Unit } from '../i18n/format';
import { COMPLETE, fkey, instant, range, stat3, STAT3_THRESHOLDS } from '../test/categoryFixtures';
import type { ExploreResult } from './autovis';
import { summaryFacts } from './reduce';
import { capTiles, statDelta, statPlan, statTextMode, statTiles } from './stat';
import type { Thresholds } from './thresholds';

const NONE: Unit = { kind: 'none' };
const T3: Thresholds = STAT3_THRESHOLDS;
type NonString = Exclude<ExploreResult, { kind: 'string' }>;

function plan(
  r: ExploreResult,
  options: VisOptions | undefined,
  o: { base?: ExploreResult | null; thresholds?: Thresholds | null } = {},
) {
  return statPlan(r as NonString, {
    title: 'Latency',
    unit: NONE,
    options,
    thresholds: o.thresholds === undefined ? T3 : o.thresholds,
    legendFormat: null,
    base: (o.base ?? null) as NonString | null,
  });
}

const WARN: Completeness = { ...COMPLETE, warnings: ['series limit reached'] };
const TRUNC: Completeness = { ...COMPLETE, truncated: true };

describe('unit:stat-defaults', () => {
  it('a stat without options: value colour, auto text, sparkline, auto orientation', () => {
    const r = range([{ labels: { job: 'api' }, values: [1, 2, 3] }]);
    const p = plan(r, undefined, { thresholds: null });
    expect(p.spec).toMatchObject({
      kind: 'stat',
      colourMode: 'value',
      textMode: 'auto',
      graphMode: 'sparkline',
      orientation: 'auto',
    });
    expect(p.layout).toBe('single');
    expect(p.notice).toBeNull();
    // One tile: the value alone; a grid: value and name.
    expect(statTextMode(p.spec.textMode, 1)).toBe('value');
    expect(statTextMode(p.spec.textMode, 3)).toBe('valueAndName');
  });

  it('the one tile keeps its merged series as the sparkline', () => {
    const r = range([{ labels: { job: 'api' }, values: [1, 2, 3] }]);
    const tile = plan(r, undefined, { thresholds: null }).data.tiles[0];
    expect(Array.from(tile?.spark?.values ?? [])).toEqual([1, 2, 3]);
    expect(tile?.state).toBeNull();
  });
});

describe('unit:stat-tiles', () => {
  it('stat3 in a grid: keys, values, states and labels', () => {
    const tiles = statTiles(stat3(), null, {
      reducer: 'last',
      sort: 'valueDesc',
      thresholds: T3,
      legendFormat: null,
    });
    expect(tiles.map((x) => x.key)).toEqual([fkey(1), fkey(2), fkey(3)]);
    expect(tiles.map((x) => x.value)).toEqual([9, 5, 1]);
    expect(tiles.map((x) => x.state)).toEqual(['failing', 'watch', 'ok']);
    expect(tiles.map((x) => x.labels)).toEqual([
      { series: 's1' },
      { series: 's2' },
      { series: 's3' },
    ]);
    expect(tiles.map((x) => x.name)).toEqual(['s1', 's2', 's3']);
    // An instant answer has no sparkline.
    expect(tiles.every((x) => x.spark === null)).toBe(true);
  });

  it('70 series with only value 3 failing: 64 tiles that keep the failing, min and max', () => {
    const specs = Array.from({ length: 70 }, (_, i) => ({
      labels: { n: String(70 - i) },
      value: 70 - i,
    }));
    const opts = {
      reducer: 'last',
      sort: 'valueDesc',
      thresholds: null,
      legendFormat: null,
    } as const;
    // No threshold makes only the 3 fail: its state is set by hand, as the fixture says.
    const all = statTiles(instant(specs), null, opts).map((x) =>
      x.value === 3 ? { ...x, state: 'failing' as const } : { ...x, state: 'ok' as const },
    );
    const capped = capTiles(all);
    expect(capped.drawn).toHaveLength(64);
    const keys = new Set(capped.drawn.map((x) => x.key));
    expect(keys.has(fkey(68))).toBe(true); // value 3
    expect(keys.has(fkey(70))).toBe(true); // value 1 (min)
    expect(keys.has(fkey(1))).toBe(true); // value 70 (max)
    expect(capped.kept).toEqual({ min: true, max: true, worst: 1 });
    // The plan caps the same way and says so in its coverage.
    const p = plan(instant(specs), { layout: 'grid' }, { thresholds: null });
    expect(p.data.tiles).toHaveLength(64);
    expect(p.coverage).toMatchObject({ total: 70, drawn: 64, keptMin: true, keptMax: true });
  });
});

describe('unit:stat-single-multi', () => {
  const base = instant([
    { labels: { series: 's1' }, value: 6 },
    { labels: { series: 's2' }, value: 5 },
    { labels: { series: 's3' }, value: 2 },
  ]);

  it('single on 3 series is a grid of 3 in sort order, with the notice and matched baselines', () => {
    const p = plan(stat3(), { layout: 'single' }, { base });
    expect(p.layout).toBe('grid');
    expect(p.notice).toBe('3 series: shown as a grid');
    expect(p.data.tiles.map((x) => x.name)).toEqual(['s1', 's2', 's3']);
    expect(p.data.tiles.map((x) => x.baseline)).toEqual([6, 5, 2]);
    expect(p.data.tiles.map((x) => statDelta(x.value, x.baseline, COMPLETE).text)).toEqual([
      '▲ 50 %',
      '= 0 %',
      '▼ 50 %',
    ]);
    expect(p.facts.current?.series).toBe('s1');
  });

  it('a single series stays single, with no notice', () => {
    const one = instant([{ labels: { series: 's1' }, value: 9 }]);
    const p = plan(one, { layout: 'single' });
    expect(p.layout).toBe('single');
    expect(p.notice).toBeNull();
    expect(p.data.tiles).toHaveLength(1);
  });
});

describe('unit:stat-single-value-multi', () => {
  it('value text on 3 series: a grid with names, the notice, and the saved options unchanged', () => {
    const options: VisOptions = { layout: 'single', textMode: 'value' };
    const saved = JSON.stringify(options);
    const p = plan(stat3(), options);
    expect(p.layout).toBe('grid');
    expect(p.notice).toBe('3 series: shown as a grid with names');
    expect(p.spec.textMode).toBe('valueAndName');
    expect(statTextMode(p.spec.textMode, p.data.tiles.length)).toBe('valueAndName');
    expect(JSON.stringify(options)).toBe(saved);
  });

  it('one series: one tile, the value alone', () => {
    const one = instant([{ labels: { series: 's1' }, value: 9 }]);
    const p = plan(one, { layout: 'single', textMode: 'value' });
    expect(p.data.tiles).toHaveLength(1);
    expect(p.spec.textMode).toBe('value');
    expect(statTextMode(p.spec.textMode, 1)).toBe('value');
  });
});

describe('unit:stat-delta', () => {
  it('the delta, and why there is none', () => {
    expect(statDelta(120, 100, COMPLETE)).toEqual({ text: '▲ 20 %', reason: null, note: null });
    expect(statDelta(120, 0, COMPLETE)).toEqual({
      text: null,
      reason: 'No delta: the baseline is 0',
      note: null,
    });
    expect(statDelta(100, 100, COMPLETE).text).toBe('= 0 %');
    expect(statDelta(120, null, COMPLETE)).toEqual({
      text: null,
      reason: 'No delta: no baseline value for this series',
      note: null,
    });
    expect(statDelta(120, NaN, COMPLETE).reason).toBe(
      'No delta: no baseline value for this series',
    );
  });

  it('an incomplete baseline qualifies the delta and its tooltip', () => {
    expect(statDelta(120, 100, WARN)).toEqual({
      text: '▲ 20 % (baseline limited)',
      reason: null,
      note: 'baseline limited (1 warning)',
    });
    expect(statDelta(120, 100, TRUNC)).toEqual({
      text: '▲ 20 % (baseline truncated)',
      reason: null,
      note: 'baseline truncated',
    });
  });

  it('an unmatched key has a null baseline', () => {
    const base = instant([{ key: fkey(9), labels: { series: 'other' }, value: 100 }]);
    const r = instant([{ labels: { series: 's1' }, value: 120 }]);
    expect(plan(r, undefined, { base }).data.tiles[0]?.baseline).toBeNull();
  });

  it('the ratio needs a complete baseline run', () => {
    const r = instant([{ labels: { series: 's1' }, value: 120 }]);
    const ratio = (q: Completeness): number | null => {
      const base = instant([{ labels: { series: 's1' }, value: 100 }], q);
      const p = plan(r, undefined, { base });
      return summaryFacts('stat', 'Latency', r, p.all, NONE, q).baselineRatio;
    };
    expect(ratio(COMPLETE)).toBe(1.2);
    expect(ratio(WARN)).toBeNull();
    expect(ratio(TRUNC)).toBeNull();
  });
});

describe('unit:stat-bounds', () => {
  it('min and max set the sparklines’ shared value axis; min alone past the data gives a span', () => {
    const r = range([{ labels: { job: 'api' }, values: [100, 120, 150] }]);
    expect(plan(r, { min: 0, max: 200 }, { thresholds: null }).spec.valueRange).toEqual({
      min: 0,
      max: 200,
    });
    const p = plan(r, { min: 300 }, { thresholds: null });
    expect(p.spec.valueRange).toEqual({ min: 300, max: 350 });
    expect(p.coverage.outside).toBe(3);
    expect(plan(r, undefined, { thresholds: null }).spec.valueRange).toBeUndefined();
  });
});

describe('stat on a LogQL count (T27-002, owner decision 2026-12-01)', () => {
  it('the sparkline draws a step with no sample as 0; the value keeps its reducer', () => {
    const series = [
      {
        key: fkey(1),
        labels: { host: 'a' },
        timestamps: Float64Array.of(0, 10, 20, 30, 40, 50),
        values: Float64Array.of(NaN, 3, NaN, NaN, 5, NaN),
      },
    ];
    const plainR: ExploreResult = {
      kind: 'series',
      source: 'range',
      series,
      stepMs: 10,
      completeness: COMPLETE,
    };
    const r: ExploreResult = { ...plainR, countLike: true };
    const o = { sort: 'none' as const, thresholds: null, legendFormat: null };
    const [mean] = statTiles(r, null, { ...o, reducer: 'mean' });
    expect(mean?.value).toBe(4);
    expect(Array.from(mean?.spark?.values ?? [])).toEqual([0, 3, 0, 0, 5, 0]);
    expect(statTiles(r, null, { ...o, reducer: 'count' })[0]?.value).toBe(2);
    expect(statTiles(r, null, { ...o, reducer: 'last' })[0]?.value).toBe(5);
    const plain = statTiles(plainR, null, { ...o, reducer: 'mean' })[0];
    expect(Number.isNaN(plain?.spark?.values[0])).toBe(true);
  });
});

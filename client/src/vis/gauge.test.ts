/**
 * `unit:gauge-plan` and `unit:bullet-plan` (#430; T22 §4.8, T22-031 to T22-033, VIZ-096, VIZ-097):
 * the shared scale with `niceMax` and the target, the threshold bands with the value's band, the
 * `vs target` text and its arrow colour by the threshold direction, and the plans over the stat's
 * tiles.
 */
import { describe, expect, it } from 'vitest';
import type { VisOptions } from '../api/types';
import type { Unit } from '../i18n/format';
import { instant, range } from '../test/categoryFixtures';
import type { ExploreResult } from './autovis';
import {
  bandAlpha,
  bandAt,
  bulletPlan,
  gaugeBands,
  gaugePlan,
  gaugeScale,
  vsTarget,
} from './gauge';
import type { Thresholds } from './thresholds';

type NonString = Exclude<ExploreResult, { kind: 'string' }>;
const NONE: Unit = { kind: 'none' };
const PERCENT: Unit = { kind: 'percent' };
const DISK: Thresholds = {
  direction: 'above',
  steps: [
    { value: 80, state: 'watch', label: '' },
    { value: 90, state: 'failing', label: '' },
  ],
};
const BELOW_75: Thresholds = {
  direction: 'below',
  steps: [{ value: 75, state: 'watch', label: '' }],
};
const ABOVE_75: Thresholds = {
  direction: 'above',
  steps: [{ value: 75, state: 'watch', label: '' }],
};

const scale = (
  values: readonly number[],
  o: { unit?: Unit; min?: number; max?: number; target?: number; thresholds?: Thresholds },
) =>
  gaugeScale(values, {
    unit: o.unit ?? NONE,
    min: o.min,
    max: o.max,
    target: o.target ?? null,
    thresholds: o.thresholds ?? null,
  });

describe('unit:gauge-plan scale (T22 §4.8, T22-028)', () => {
  it('87 % → 0–100; 3.2 → 0–5; −4 with max 10 → −4–10', () => {
    expect(scale([87], { unit: PERCENT })).toEqual({ min: 0, max: 100 });
    expect(scale([3.2], {})).toEqual({ min: 0, max: 5 });
    expect(scale([-4], { max: 10 })).toEqual({ min: -4, max: 10 });
  });

  it('the target is an input: 87 with target 120 → 0–200; 87 % with target 95 % → 0–100', () => {
    expect(scale([87], { target: 120 })).toEqual({ min: 0, max: 200 });
    expect(scale([87], { unit: PERCENT, target: 95 })).toEqual({ min: 0, max: 100 });
  });

  it('a percent scale passes 100 only when a value or the target does', () => {
    expect(scale([87], { unit: PERCENT, target: 130 })).toEqual({ min: 0, max: 200 });
    expect(scale([140], { unit: PERCENT })).toEqual({ min: 0, max: 200 });
    expect(scale([0.4], { unit: { kind: 'percentunit' } })).toEqual({ min: 0, max: 1 });
  });

  it('the threshold steps count; explicit bounds win; no span keeps min', () => {
    expect(
      scale([4], { thresholds: { ...DISK, steps: [{ value: 450, state: 'watch', label: '' }] } }),
    ).toEqual({
      min: 0,
      max: 500,
    });
    expect(scale([87], { min: 10, max: 50 })).toEqual({ min: 10, max: 50 });
    expect(scale([], {})).toEqual({ min: 0, max: 1 });
  });
});

describe('unit:gauge-plan bands (T22-032)', () => {
  it('watch 80, failing 90 over 0–100 → [0, 80) ok, [80, 90) watch, [90, 100] failing', () => {
    const bands = gaugeBands(DISK, { min: 0, max: 100 });
    expect(bands).toEqual([
      { from: 0, to: 80, state: 'ok' },
      { from: 80, to: 90, state: 'watch' },
      { from: 90, to: 100, state: 'failing' },
    ]);
    // 87 sits in the watch band, drawn at full alpha; the others at 35 %.
    const at = bandAt(bands, 87);
    expect(at).toBe(1);
    expect(bands.map((b, i) => bandAlpha('gauge', b, i === at))).toEqual([1, 1, 0.35]);
    expect(bandAt(bands, 90)).toBe(2);
    expect(bandAt(bands, 100)).toBe(2);
    expect(bandAt(bands, 79.9)).toBe(0);
  });

  it('a value off the scale holds the end band; NaN holds none; no thresholds → no bands', () => {
    const bands = gaugeBands(DISK, { min: 0, max: 100 });
    expect(bandAt(bands, 150)).toBe(2);
    expect(bandAt(bands, -3)).toBe(0);
    expect(bandAt(bands, NaN)).toBe(-1);
    expect(gaugeBands(null, { min: 0, max: 100 })).toEqual([]);
  });

  it('below: the bad side is low; steps off the scale are clipped', () => {
    expect(gaugeBands(BELOW_75, { min: 0, max: 100 })).toEqual([
      { from: 0, to: 75, state: 'watch' },
      { from: 75, to: 100, state: 'ok' },
    ]);
    expect(gaugeBands(DISK, { min: 0, max: 85 })).toEqual([
      { from: 0, to: 80, state: 'ok' },
      { from: 80, to: 85, state: 'watch' },
    ]);
  });

  it('bullet ranges: 18 % with the value at 30 %; an OK range is opaque', () => {
    const bands = gaugeBands(DISK, { min: 0, max: 100 });
    expect(bands.map((b, i) => bandAlpha('bullet', b, i === 1))).toEqual([1, 0.3, 0.18]);
  });
});

describe('unit:gauge-plan plan (T22-032)', () => {
  it('one value with thresholds: the scale, the bands, the tile state and band', () => {
    const p = gaugePlan(instant([{ labels: { host: 'a' }, value: 87 }]) as NonString, {
      title: 'Disk',
      unit: PERCENT,
      options: undefined,
      thresholds: DISK,
      legendFormat: null,
      base: null,
    });
    expect(p.spec.kind).toBe('gauge');
    expect(p.spec.scale).toEqual({ min: 0, max: 100 });
    expect(p.spec.bands).toBe(true);
    expect(p.bands.map((b) => b.state)).toEqual(['ok', 'watch', 'failing']);
    expect(p.layout).toBe('single');
    expect(p.data.kind).toBe('stats');
    expect(p.tiles.map((x) => [x.tile.value, x.tile.state, x.band])).toEqual([[87, 'watch', 1]]);
    expect(p.tiles[0]?.vsTarget).toBeNull();
  });

  it('several values share one scale in a grid; bands: false is kept on the spec', () => {
    const r = instant([
      { labels: { host: 'a' }, value: 12 },
      { labels: { host: 'b' }, value: 340 },
    ]) as NonString;
    const p = gaugePlan(r, {
      title: 'Load',
      unit: NONE,
      options: { bands: false, sort: 'valueAsc' } satisfies VisOptions,
      thresholds: null,
      legendFormat: null,
      base: null,
    });
    expect(p.spec.scale).toEqual({ min: 0, max: 500 });
    expect(p.spec.bands).toBe(false);
    expect(p.layout).toBe('grid');
    expect(p.tiles.map((x) => x.tile.value)).toEqual([12, 340]);
    expect(p.tiles.map((x) => x.band)).toEqual([-1, -1]);
  });

  it('a value outside a fixed range is counted', () => {
    const p = gaugePlan(range([{ labels: { host: 'a' }, values: [1, 2, 130] }]) as NonString, {
      title: 'Disk',
      unit: PERCENT,
      options: { min: 0, max: 100 },
      thresholds: DISK,
      legendFormat: null,
      base: null,
    });
    expect(p.coverage.outside).toBe(1);
  });
});

describe('unit:bullet-plan (T22-033)', () => {
  it('below: value 70, target 80, watch 75 → the watch measure and ▼ 12.5 % in the watch colour', () => {
    expect(vsTarget(70, 80, BELOW_75)).toEqual({ text: '▼ 12.5 % vs target', tone: 'watch' });
    const p = bulletPlan(instant([{ labels: { job: 'api' }, value: 70 }]) as NonString, {
      title: 'Throughput',
      unit: NONE,
      options: { target: 80 },
      thresholds: BELOW_75,
      legendFormat: null,
      base: null,
    });
    expect(p.spec.kind).toBe('bullet');
    expect(p.spec.target).toBe(80);
    expect(p.spec.orientation).toBe('horizontal');
    expect(p.tiles[0]?.tile.state).toBe('watch');
    expect(p.tiles[0]?.vsTarget).toEqual({ text: '▼ 12.5 % vs target', tone: 'watch' });
  });

  it('above, same numbers: the measure is OK and the arrow in text-secondary', () => {
    expect(vsTarget(70, 80, ABOVE_75)).toEqual({ text: '▼ 12.5 % vs target', tone: 'secondary' });
    const p = bulletPlan(instant([{ labels: { job: 'api' }, value: 70 }]) as NonString, {
      title: 'Throughput',
      unit: NONE,
      options: { target: 80, orientation: 'vertical' },
      thresholds: ABOVE_75,
      legendFormat: null,
      base: null,
    });
    expect(p.tiles[0]?.tile.state).toBe('ok');
    expect(p.tiles[0]?.vsTarget?.tone).toBe('secondary');
    expect(p.spec.orientation).toBe('vertical');
  });

  it('a miss on the bad side above: ▲ in the state colour; no thresholds: text-secondary', () => {
    expect(vsTarget(90, 80, ABOVE_75)).toEqual({ text: '▲ 12.5 % vs target', tone: 'watch' });
    expect(vsTarget(90, 80, null)).toEqual({ text: '▲ 12.5 % vs target', tone: 'secondary' });
    expect(vsTarget(80, 80, ABOVE_75)?.text).toBe('= 0 % vs target');
  });

  it('no target, a zero target or no value: no text', () => {
    expect(vsTarget(70, null, BELOW_75)).toBeNull();
    expect(vsTarget(70, 0, BELOW_75)).toBeNull();
    expect(vsTarget(NaN, 80, BELOW_75)).toBeNull();
  });

  it('the target widens the auto scale; a single bullet has one scale for its ticks', () => {
    const p = bulletPlan(instant([{ labels: { job: 'api' }, value: 87 }]) as NonString, {
      title: 'Latency',
      unit: NONE,
      options: { target: 120 },
      thresholds: null,
      legendFormat: null,
      base: null,
    });
    expect(p.spec.scale).toEqual({ min: 0, max: 200 });
    expect(p.tiles[0]?.vsTarget).toEqual({ text: '▼ 27.5 % vs target', tone: 'secondary' });
  });
});

/**
 * `unit:bargauge-plan` (#415; T22-028 to T22-030, VIZ-101): `niceMax`, the shared scale, the
 * `worst` sort, the cap past 2 000 rows (min, max and the failing kept), the vertical cap, the LCD
 * segment states at watch 80 and failing 90, the table view's columns and the options' defaults.
 */
import { describe, expect, it } from 'vitest';
import { bargaugeOptions } from '../boards/options';
import type { CategoryRow } from '../data/frames';
import { fkey, instant } from '../test/categoryFixtures';
import { DISK_THRESHOLDS, diskHosts } from '../dev/gaugeSynth';
import type { BargaugeSpec } from '../engine/api';
import type { ExploreResult } from './autovis';
import {
  BARGAUGE_CAP,
  bargaugeModel,
  bargaugeRows,
  bargaugeScale,
  fitBargauge,
  lcdStates,
  sortWorst,
} from './bargauge';
import { niceMax } from './scale';
import type { Thresholds } from './thresholds';

type Result = Exclude<ExploreResult, { kind: 'string' }>;
const NONE = { kind: 'none' } as const;
const PERCENT = { kind: 'percent' } as const;
/** 6 px per character, as the panel's offscreen measure in the tests. */
const measure = (s: string): number => 6 * Array.from(s).length;

function row(n: number, value: number, state: CategoryRow['state'] = null): CategoryRow {
  return {
    key: fkey(n),
    labels: { host: `h${String(n)}` },
    name: `h${String(n)}`,
    value,
    state,
    baseline: null,
    anomaly: null,
    members: null,
  };
}

function model(r: ExploreResult, options = {}, thresholds: Thresholds | null = null) {
  return bargaugeModel(r as Result, { title: 'Disk', unit: PERCENT, options, thresholds });
}

describe('unit:bargauge-plan niceMax (T22-028)', () => {
  it('87 % → 100, 0.4 percentunit → 1, 3.2 → 5, 0 → 1', () => {
    expect(niceMax([87], [], PERCENT)).toBe(100);
    expect(niceMax([0.4], [], { kind: 'percentunit' })).toBe(1);
    expect(niceMax([3.2], [], NONE)).toBe(5);
    expect(niceMax([0], [], NONE)).toBe(1);
  });

  it('the smallest 1, 2 or 5 × 10^k at least 1.1 × the largest |value| or step', () => {
    expect(niceMax([87], [], NONE)).toBe(100);
    expect(niceMax([1.5], [], NONE)).toBe(2);
    expect(niceMax([-180], [], NONE)).toBe(200);
    expect(niceMax([4], [450], NONE)).toBe(500);
    expect(niceMax([NaN, Infinity, 0.004], [], NONE)).toBe(0.005);
    expect(niceMax([], [], NONE)).toBe(1);
  });
});

describe('unit:bargauge-plan scale (T22-028)', () => {
  const rows = [row(1, 3.2), row(2, 1)];
  it('auto [0, niceMax]; the least value when negative; the bounds over it', () => {
    expect(bargaugeScale(rows, null, NONE, { min: undefined, max: undefined })).toEqual({
      min: 0,
      max: 5,
    });
    expect(
      bargaugeScale([...rows, row(3, -2)], null, NONE, { min: undefined, max: undefined }),
    ).toEqual({ min: -2, max: 5 });
    expect(bargaugeScale(rows, null, NONE, { min: undefined, max: 10 })).toEqual({
      min: 0,
      max: 10,
    });
    expect(bargaugeScale(rows, null, NONE, { min: 1, max: 4 })).toEqual({ min: 1, max: 4 });
  });

  it('percent rows share 0–100 % (VIZ-101)', () => {
    const m = model(diskHosts(20, { 3: 95 }), { mode: 'lcd' }, DISK_THRESHOLDS);
    expect(m.spec.scale).toEqual({ min: 0, max: 100 });
    expect(m.spec.mode).toBe('lcd');
    expect(m.spec.thresholds?.map((l) => [l.value, l.state])).toEqual([
      [80, 'watch'],
      [90, 'failing'],
    ]);
    expect(m.all).toHaveLength(20);
  });
});

describe('unit:bargauge-plan sort (T22-028)', () => {
  it('worst: failing, degraded, watch, ok, unknown; then the value descending', () => {
    const rows = [
      row(1, 10, 'ok'),
      row(2, 50, 'watch'),
      row(3, 91, 'failing'),
      row(4, NaN, 'unknown'),
      row(5, 40, 'ok'),
      row(6, 95, 'failing'),
      row(7, 70, 'degraded'),
    ];
    expect(sortWorst(rows).map((r) => r.name)).toEqual(['h6', 'h3', 'h7', 'h2', 'h5', 'h1', 'h4']);
  });

  it('the model sorts worst first with `sort: worst`', () => {
    const m = model(diskHosts(10, { 4: 95, 7: 85 }), { sort: 'worst' }, DISK_THRESHOLDS);
    expect(m.all.slice(0, 2).map((r) => r.labels['host'])).toEqual(['host-0004', 'host-0007']);
  });
});

describe('unit:bargauge-plan cap (T22-029, T22-006)', () => {
  it('2 500 rows: capMarks keeps 2 000 with min, max and every failing row', () => {
    const hot: Record<number, number> = {};
    // The failing rows sort last by value ascending: the cap must keep them.
    for (const n of [2401, 2402, 2403]) hot[n] = 95;
    hot[2500] = 0;
    const m = model(diskHosts(2500, hot), { sort: 'valueAsc' }, DISK_THRESHOLDS);
    const fit = fitBargauge(m, { width: 600, height: 300 }, measure);
    expect(fit.notice).toBeNull();
    if (fit.notice !== null) return;
    expect(fit.cap).toBe(BARGAUGE_CAP);
    expect(fit.data.categories).toHaveLength(2000);
    const names = new Set(fit.data.categories.map((r) => r.labels['host']));
    for (const n of ['host-2401', 'host-2402', 'host-2403', 'host-2500']) {
      expect(names.has(n)).toBe(true);
    }
    expect(fit.coverage).toMatchObject({ total: 2500, drawn: 2000, keptMin: true, keptMax: true });
    expect(fit.coverage.keptWorst).toBe(3);
    // The table view keeps every row: 500 not drawn.
    expect(fit.rows.rows).toHaveLength(2500);
    expect(fit.rows.rows.filter((r) => !r.drawn)).toHaveLength(500);
  });

  it('up to 2 000 rows: all drawn, horizontally, whatever the height', () => {
    const m = model(diskHosts(2000), {}, DISK_THRESHOLDS);
    const fit = fitBargauge(m, { width: 600, height: 120 }, measure);
    expect(fit.notice).toBeNull();
    if (fit.notice !== null) return;
    expect(fit.data.categories).toHaveLength(2000);
    expect(fit.spec.scale).toEqual({ min: 0, max: 100 });
  });

  it('vertical: columns at least 24 px wide, capped by the width', () => {
    const m = model(diskHosts(100), { orientation: 'vertical' });
    const fit = fitBargauge(m, { width: 480, height: 300 }, measure);
    expect(fit.notice).toBeNull();
    if (fit.notice !== null) return;
    // (480 − 2 × 8 px padding) / 24 px.
    expect(fit.cap).toBe(19);
    expect(fit.data.categories).toHaveLength(19);
    expect(fit.coverage.total).toBe(100);
  });

  it('a cell under one row is tooSmall and draws nothing', () => {
    const m = model(diskHosts(5));
    const fit = fitBargauge(m, { width: 600, height: 12 }, measure);
    expect(fit.notice).toBe('tooSmall');
    expect(fit.notice === 'tooSmall' ? fit.text : '').toMatch(/^too small: 5 bars/);
    expect(fit.coverage).toMatchObject({ total: 5, drawn: 0 });
    expect(fit.rows.rows.every((r) => !r.drawn)).toBe(true);
  });
});

describe('unit:bargauge-plan LCD (T22-030)', () => {
  const spec: BargaugeSpec = {
    kind: 'bargauge',
    title: 'Disk',
    unit: PERCENT,
    orientation: 'horizontal',
    mode: 'lcd',
    track: true,
    scale: { min: 0, max: 100 },
    thresholds: [
      { value: 80, state: 'watch', label: '' },
      { value: 90, state: 'failing', label: '' },
    ],
  };

  it('4 px segments with 2 px gaps; lit ones take their own position’s state', () => {
    // 600 px: 100 segments, each 1 % of the scale; segment i's centre at (6i + 2) / 6 %.
    const s = lcdStates(spec, 600, 95);
    expect(s).toHaveLength(100);
    expect(s.slice(0, 80).every((x) => x === 'ok')).toBe(true);
    expect(s.slice(80, 90).every((x) => x === 'watch')).toBe(true);
    expect(s.slice(90, 95).every((x) => x === 'failing')).toBe(true);
    expect(s.slice(95).every((x) => x === null)).toBe(true);
  });

  it('a value below the first step lights only OK segments; no thresholds → no state', () => {
    expect(lcdStates(spec, 600, 50).filter((x) => x !== null)).toHaveLength(50);
    expect(lcdStates(spec, 600, 50).includes('watch')).toBe(false);
    const plain: BargaugeSpec = { ...spec, thresholds: [] };
    expect(new Set(lcdStates(plain, 60, 100))).toEqual(new Set(['ok']));
  });

  it('below: the worse side is under the step', () => {
    const below: BargaugeSpec = {
      ...spec,
      direction: 'below',
      thresholds: [{ value: 20, state: 'failing', label: '' }],
    };
    const s = lcdStates(below, 600, 30);
    expect(s).toHaveLength(100);
    expect(s.slice(0, 20).every((x) => x === 'failing')).toBe(true);
    expect(s.slice(20, 30).every((x) => x === 'ok')).toBe(true);
  });
});

describe('unit:bargauge-plan table view and options (T22-030, §4.7.8)', () => {
  it('name, value, min, max, state, drawn', () => {
    const all = [row(1, 95, 'failing'), row(2, NaN, 'unknown')];
    const t = bargaugeRows(all, [all[0] as CategoryRow], model(instant([]), { max: 100 }).spec);
    expect(t.columns).toEqual(['name', 'value', 'min', 'max', 'state', 'drawn']);
    expect(t.rows.map((r) => r.cells)).toEqual([
      ['h1', '95', '0', '100', 'failing', 'yes'],
      ['h2', '', '0', '100', 'unknown', 'no'],
    ]);
  });

  it('defaults: last, valueDesc, horizontal, gradient, the track on', () => {
    expect(bargaugeOptions(undefined)).toEqual({
      reducer: 'last',
      categoryBy: '',
      sort: 'valueDesc',
      orientation: 'horizontal',
      min: undefined,
      max: undefined,
      mode: 'gradient',
      track: true,
    });
    expect(bargaugeOptions({ sort: 'worst', mode: 'lcd', track: false })).toMatchObject({
      sort: 'worst',
      mode: 'lcd',
      track: false,
    });
  });

  it('a scalar is one row', () => {
    const m = model({
      kind: 'scalar',
      scalar: { value: 42, timestampMs: 0 },
      completeness: (instant([]) as Result).completeness,
    });
    expect(m.all).toHaveLength(1);
  });
});

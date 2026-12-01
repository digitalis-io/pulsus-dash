/**
 * `unit:gauge-canvas` (#431; T22-032, T22-033, T22-023, ADR-0057): the Canvas 2D gauge and bullet
 * over a `stats` frame through a recording context (7 px per character): the track, the value arc
 * and the band ring with the value's band at full strength, the glyph of a non-OK tile, the small
 * tile rule, the baseline ghost tick; the bullet's ranges, measure, target, `vs target` text and the
 * single tile's 5-tick axis; and the frame data rules.
 */
import { describe, expect, it } from 'vitest';
import type { BulletSpec, FrameData, FrameSummary, GaugeSpec, StatTile } from '../api';
import { validateFrameData } from '../../data/frames';
import { barFillOf } from '../../test/barFills';
import { fkey } from '../../test/categoryFixtures';
import { harness, type Harness } from '../../test/engineHarness';
import { capMarks, categoryCoverage } from '../../vis/reduce';
import { EMPTY_COVERAGE } from '../../data/frames';
import { Canvas2DEngine } from './Canvas2DEngine';
import { arcStroke } from './gaugeTiles';
import { themeColours, withAlpha } from './palette';

const W = { fromMs: 0, toMs: 60_000 };
const colours = themeColours('dark');
const PCT = { kind: 'percent' } as const;
const NONE = { kind: 'none' } as const;
const DISK_RANGES = [
  { from: 0, to: 80, state: 'ok' },
  { from: 80, to: 90, state: 'watch' },
  { from: 90, to: 100, state: 'failing' },
] as const;

function gauge(o: Partial<GaugeSpec> = {}): GaugeSpec {
  return {
    kind: 'gauge',
    title: 'Disk',
    unit: PCT,
    scale: { min: 0, max: 100 },
    ranges: DISK_RANGES,
    bands: true,
    thresholds: [
      { value: 80, state: 'watch', label: '' },
      { value: 90, state: 'failing', label: '' },
    ],
    direction: 'above',
    ...o,
  };
}

function bullet(o: Partial<BulletSpec> = {}): BulletSpec {
  return {
    kind: 'bullet',
    title: 'Throughput',
    unit: NONE,
    scale: { min: 0, max: 100 },
    ranges: [
      { from: 0, to: 75, state: 'watch' },
      { from: 75, to: 100, state: 'ok' },
    ],
    thresholds: [{ value: 75, state: 'watch', label: '' }],
    direction: 'below',
    orientation: 'horizontal',
    target: 80,
    ...o,
  };
}

function tile(n: number, value: number, state: StatTile['state'], baseline: number | null = null) {
  return {
    key: fkey(n),
    labels: { host: `h${String(n)}` },
    name: `h${String(n)}`,
    value,
    state,
    baseline,
    anomaly: null,
    spark: null,
  } satisfies StatTile;
}

function stats(tiles: readonly StatTile[]): FrameData {
  const coverage = categoryCoverage({
    all: tiles,
    capped: capMarks(tiles, tiles.length),
    query: EMPTY_COVERAGE.query,
    baseline: null,
    outside: 0,
    duplicates: 0,
    conflicts: 0,
  });
  return { kind: 'stats', tiles, coverage };
}

function show(h: Harness, s: GaugeSpec | BulletSpec, d: FrameData, w = 300, hgt = 200) {
  h.frame.setSpec(s);
  h.frame.setData(d);
  h.frame.setTimeWindow(W);
  h.frame.resize(w, hgt, 1);
  h.flush();
  const a: FrameSummary | undefined = h.a11y.at(-1);
  if (a === undefined) throw new Error('no a11y summary');
  return a;
}

const texts = (h: Harness): string[] =>
  h
    .layer()
    .calls('fillText')
    .map((o) => String(o.args[0]));
const strokes = (h: Harness) => h.layer().calls('stroke');

describe('unit:gauge-canvas gauge (T22-032)', () => {
  it('a tile: the track, the value arc in its state colour, the band ring, value and ends', () => {
    const h = harness(Canvas2DEngine);
    const s = show(h, gauge(), stats([tile(1, 87, 'watch')]));
    expect(s.kind).toBe('gauge');
    expect(s.seriesShown).toBe(1);
    const stroke = arcStroke({ x: 0, y: 0, width: 300, height: 200 });
    expect(stroke).toBe(24);
    const st = strokes(h);
    expect(st.some((o) => o.strokeStyle === colours.chip && o.lineWidth === stroke)).toBe(true);
    expect(st.some((o) => o.strokeStyle === colours.state.watch && o.lineWidth === stroke)).toBe(
      true,
    );
    // The band ring: 4 px; the value's band (watch) at full strength, the other state band at
    // 35 %, the OK band in the raised surface.
    const ring = st.filter((o) => o.lineWidth === 4).map((o) => o.strokeStyle);
    expect(ring).toContain(colours.state.watch);
    expect(ring).toContain(withAlpha(colours.state.failing, 0.35));
    expect(ring).toContain(colours.raised);
    const t = texts(h);
    expect(t).toContain('◐');
    expect(t).toContain('87 %');
    expect(t).toContain('0 %');
    expect(t).toContain('100 %');
  });

  it('bands: false draws no ring; no thresholds draws the value in its series colour', () => {
    const h = harness(Canvas2DEngine);
    show(h, gauge({ bands: false }), stats([tile(1, 87, 'watch')]));
    expect(strokes(h).some((o) => o.lineWidth === 4)).toBe(false);
    const plain = harness(Canvas2DEngine);
    const bare = gauge({ ranges: [] });
    delete (bare as { thresholds?: unknown }).thresholds;
    show(plain, bare, stats([tile(1, 40, null)]));
    const series = new Set(colours.series);
    expect(strokes(plain).some((o) => series.has(o.strokeStyle))).toBe(true);
    expect(texts(plain)).not.toContain('◐');
  });

  it('below 64 × 64 px a tile keeps the value and glyph and drops the arc', () => {
    const h = harness(Canvas2DEngine);
    show(h, gauge(), stats([tile(1, 95, 'failing')]), 60, 60);
    expect(strokes(h).some((o) => o.lineWidth >= 6)).toBe(false);
    expect(texts(h)).toContain('■');
    expect(texts(h)).toContain('95 %');
  });

  it('the baseline ghost: a 2 px dashed text-muted tick across the arc', () => {
    const h = harness(Canvas2DEngine);
    show(h, gauge({ baselineOffset: '1d' }), stats([tile(1, 87, 'watch', 60)]));
    const dash = h.layer().calls('setLineDash');
    expect(dash.some((o) => Array.isArray(o.args[0]) && (o.args[0] as unknown[]).length > 0)).toBe(
      true,
    );
    expect(strokes(h).some((o) => o.strokeStyle === colours.ghost && o.lineWidth === 2)).toBe(true);
  });

  it('a grid: one card per tile, each named', () => {
    const h = harness(Canvas2DEngine);
    const s = show(
      h,
      gauge(),
      stats([tile(1, 95, 'failing'), tile(2, 40, 'ok'), tile(3, 85, 'watch')]),
      600,
      300,
    );
    expect(s.seriesShown).toBe(3);
    const t = texts(h);
    for (const n of ['h1', 'h2', 'h3']) expect(t).toContain(n);
    expect(t.filter((x) => x === '■' || x === '◐')).toHaveLength(2);
  });
});

describe('unit:gauge-canvas bullet (T22-033)', () => {
  it('a tile: ranges at 18 % with the value’s at 30 %, the measure, the target, vs target', () => {
    const h = harness(Canvas2DEngine);
    const s = show(h, bullet(), stats([tile(1, 70, 'watch')]), 400, 120);
    expect(s.kind).toBe('bullet');
    const fills = h.layer().calls('fillRect');
    // The value's range (watch, [0, 75)) at 30 %; the OK range in surface-2.
    expect(fills.some((o) => o.fillStyle === withAlpha(colours.state.watch, 0.3))).toBe(true);
    expect(fills.some((o) => o.fillStyle === colours.chip)).toBe(true);
    // The measure: the shared bar fill in the state colour.
    const measure = h
      .layer()
      .ops.map((o) => barFillOf(o, new Set([colours.state.watch])))
      .filter((b) => b !== null);
    expect(measure.length).toBeGreaterThan(0);
    // The target: a 2 px line in the text colour.
    expect(fills.some((o) => o.args[2] === 2 && o.fillStyle === colours.text)).toBe(true);
    const t = texts(h);
    // The miss is on the bad side (below): the arrow in the watch colour, the rest muted.
    const arrow = h
      .layer()
      .calls('fillText')
      .find((o) => o.args[0] === '▼');
    expect(arrow?.fillStyle).toBe(colours.stateText.watch);
    expect(t).toContain('12.5 % vs target');
    expect(t).toContain('◐');
    // A single tile has a 5-tick value axis.
    for (const v of ['0', '25', '50', '75', '100']) expect(t).toContain(v);
  });

  it('a miss on the good side: the whole vs-target text in text-muted', () => {
    const h = harness(Canvas2DEngine);
    show(h, bullet({ direction: 'above' }), stats([tile(1, 70, 'ok')]), 400, 120);
    const vs = h
      .layer()
      .calls('fillText')
      .find((o) => o.args[0] === '▼ 12.5 % vs target');
    expect(vs?.fillStyle).toBe(colours.axisText);
  });

  it('a grid shares one scale and draws no axis; the other ranges at 18 %', () => {
    const h = harness(Canvas2DEngine);
    show(
      h,
      bullet(),
      stats([tile(1, 90, 'ok'), tile(2, 70, 'watch'), tile(3, 20, 'watch')]),
      400,
      240,
    );
    const fills = h.layer().calls('fillRect');
    expect(fills.some((o) => o.fillStyle === withAlpha(colours.state.watch, 0.18))).toBe(true);
    const t = texts(h);
    expect(t).not.toContain('25');
    for (const n of ['h1', 'h2', 'h3']) expect(t).toContain(n);
  });

  it('vertical: the bar stands up; without a target no vs-target text', () => {
    const h = harness(Canvas2DEngine);
    show(
      h,
      bullet({ orientation: 'vertical', target: null }),
      stats([tile(1, 70, 'watch')]),
      160,
      300,
    );
    expect(texts(h).some((x) => x.includes('vs target'))).toBe(false);
    const ranges = h
      .layer()
      .calls('fillRect')
      .filter((o) => o.fillStyle === withAlpha(colours.state.watch, 0.3));
    expect(ranges.length).toBeGreaterThan(0);
    const [, , w, hh] = (ranges[0]?.args ?? []).map(Number);
    expect(hh ?? 0).toBeGreaterThan(w ?? 0);
  });
});

describe('unit:gauge-canvas frame data (ADR-0057)', () => {
  it('stats of 0 to 64 tiles; more is cap; no other data kind', () => {
    expect(validateFrameData(gauge(), stats([]))).toBeNull();
    expect(validateFrameData(bullet(), stats([tile(1, 1, null)]))).toBeNull();
    const many = Array.from({ length: 65 }, (_, i) => tile(i + 1, i, null));
    expect(validateFrameData(gauge(), stats(many))).toEqual({ code: 'cap', count: 65, max: 64 });
    expect(validateFrameData(gauge(), { kind: 'series', series: [] })).toEqual({ code: 'kind' });
  });
});

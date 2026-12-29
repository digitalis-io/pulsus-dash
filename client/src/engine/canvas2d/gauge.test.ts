/**
 * `unit:gauge-canvas` (#431; T22-032, T22-033, T22-023, ADR-0057): the Canvas 2D gauge and bullet
 * over a `stats` frame through a recording context (7 px per character): the track, the value arc
 * and the threshold bands on the track, the named state of a non-OK tile, the small
 * tile rule, the baseline ghost tick; the bullet's ranges, measure, target, `vs target` text and the
 * single tile's 5-tick axis; and the frame data rules.
 */
import { describe, expect, it } from 'vitest';
import type { BulletSpec, FrameData, FrameSummary, GaugeSpec, StatTile, TileScale } from '../api';
import { validateFrameData } from '../../data/frames';
import { barFillOf } from '../../test/barFills';
import { fkey } from '../../test/categoryFixtures';
import { harness, type Harness } from '../../test/engineHarness';
import { capMarks, categoryCoverage } from '../../vis/reduce';
import { EMPTY_COVERAGE } from '../../data/frames';
import { lighten } from './barFill';
import { Canvas2DEngine } from './Canvas2DEngine';
import { splitValue } from './gauge';
import { arcStroke, GAUGE_START, GAUGE_SWEEP } from './gaugeTiles';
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
  it('a tile: the track, its bands, the value arc in its state colour, the value and ends', () => {
    const h = harness(Canvas2DEngine);
    const s = show(h, gauge(), stats([tile(1, 87, 'watch')]));
    expect(s.kind).toBe('gauge');
    expect(s.seriesShown).toBe(1);
    const stroke = arcStroke({ x: 0, y: 0, width: 300, height: 200 });
    expect(stroke).toBe(20);
    const st = strokes(h);
    // The track: the text colour at 9 %, on the panel and on a card alike.
    const track = withAlpha(colours.text, 0.09);
    expect(st.some((o) => o.strokeStyle === track && o.lineWidth === stroke)).toBe(true);
    expect(st.some((o) => o.strokeStyle === colours.state.watch && o.lineWidth === stroke)).toBe(
      true,
    );
    // The bands on the track: each non-OK band's stretch tinted, its edge in the full state colour.
    const bands = st.filter((o) => o.lineWidth === stroke).map((o) => o.strokeStyle);
    expect(bands).toContain(withAlpha(colours.state.watch, 0.26));
    expect(bands).toContain(withAlpha(colours.state.failing, 0.26));
    const edges = st.filter((o) => o.lineWidth === stroke * 0.2).map((o) => o.strokeStyle);
    expect(edges).toEqual([colours.state.watch, colours.state.failing]);
    expect(h.layer().calls('clip').length).toBeGreaterThanOrEqual(2);
    // The ramp along the arc (T22-001): deep at min, its own colour, a lit tip; then the bead.
    const ramp = h.layer().calls('createConicGradient');
    expect(ramp).toHaveLength(1);
    const stops = h
      .layer()
      .calls('addColorStop')
      .map((o) => o.args[1]);
    expect(stops).toContain(colours.state.watch);
    expect(stops).toContain(lighten(colours.state.watch, 0.28));
    const beads = h.layer().calls('fill');
    expect(beads.some((o) => o.fillStyle === lighten(colours.state.watch, 0.92))).toBe(true);
    // The figures, then the unit at half their size in text-muted; min and max at the ends.
    const t = texts(h);
    // A single tile names its state over the value; the figures carry no glyph.
    expect(t).toContain('◐ Watch');
    expect(t).not.toContain('◐');
    expect(t).toContain('87');
    const unit = h
      .layer()
      .calls('fillText')
      .find((o) => o.args[0] === '%');
    expect(unit?.fillStyle).toBe(colours.axisText);
    expect(t).toContain('0 %');
    expect(t).toContain('100 %');
    // A watch value: its halo in the watch colour at 35 %, and the wash inside the arc.
    const halo = st.filter((o) => o.shadowBlur > 0);
    expect(halo).toHaveLength(1);
    expect(halo[0]?.shadowColor).toBe(withAlpha(colours.state.watch, 0.35));
    expect(h.layer().calls('createRadialGradient').length).toBeGreaterThanOrEqual(1);
  });

  it('an OK value glows calmly in its own colour; a failing one the strongest (VL-004); ticks on a large arc', () => {
    const ok = harness(Canvas2DEngine);
    show(ok, gauge(), stats([tile(1, 40, 'ok')]), 600, 400);
    const calm = strokes(ok).filter((o) => o.shadowBlur > 0);
    expect(calm).toHaveLength(1);
    // Below a watch's 35 %, so a problem always outshines it.
    expect(calm[0]?.shadowColor).toBe(withAlpha(colours.state.ok, 0.35 * 0.7));
    const h = harness(Canvas2DEngine);
    show(h, gauge(), stats([tile(1, 95, 'failing')]), 600, 400);
    const halo = strokes(h).filter((o) => o.shadowBlur > 0);
    expect(halo).toHaveLength(1);
    expect(halo[0]?.strokeStyle).toBe(colours.state.failing);
    expect(halo[0]?.shadowColor).toBe(withAlpha(colours.state.failing, 0.6));
    // Eleven ticks in chart-axis and the two threshold steps in their state text colours.
    const ticks = strokes(h).filter((o) => o.strokeStyle === colours.axis);
    expect(ticks).toHaveLength(11);
    const steps = strokes(h).map((o) => o.strokeStyle);
    expect(steps).toContain(colours.stateText.watch);
    expect(steps).toContain(colours.stateText.failing);
  });

  it('splitValue: the figures and the unit after them', () => {
    expect(splitValue('87 %')).toEqual({ figures: '87', unit: '%' });
    expect(splitValue('1.5 GiB')).toEqual({ figures: '1.5', unit: 'GiB' });
    expect(splitValue('540 /s')).toEqual({ figures: '540', unit: '/s' });
    expect(splitValue('1.2k')).toEqual({ figures: '1.2k', unit: '' });
    expect(splitValue('—')).toEqual({ figures: '—', unit: '' });
  });

  it('bands: false draws no ring; no thresholds draws the value in its series colour', () => {
    const h = harness(Canvas2DEngine);
    show(h, gauge({ bands: false }), stats([tile(1, 87, 'watch')]));
    expect(strokes(h).some((o) => o.strokeStyle === withAlpha(colours.state.failing, 0.26))).toBe(
      false,
    );
    const plain = harness(Canvas2DEngine);
    const bare = gauge({ ranges: [] });
    delete (bare as { thresholds?: unknown }).thresholds;
    show(plain, bare, stats([tile(1, 40, null)]));
    const series = new Set(colours.series);
    expect(strokes(plain).some((o) => series.has(o.strokeStyle))).toBe(true);
    expect(texts(plain).some((x) => x.includes('◐'))).toBe(false);
  });

  it('below 64 × 64 px a tile keeps the value and glyph and drops the arc', () => {
    const h = harness(Canvas2DEngine);
    show(h, gauge(), stats([tile(1, 95, 'failing')]), 60, 60);
    expect(strokes(h).some((o) => o.lineWidth >= 6)).toBe(false);
    expect(texts(h)).toContain('■');
    expect(texts(h)).toContain('95');
    expect(texts(h)).toContain('%');
  });

  it('the baseline: a text-muted tick across the track at b; the delta says against what', () => {
    const h = harness(Canvas2DEngine);
    show(h, gauge({ baselineOffset: '1d' }), stats([tile(1, 87, 'watch', 60)]));
    expect(strokes(h).some((o) => o.strokeStyle === colours.ghost && o.lineWidth === 2)).toBe(true);
    const t = texts(h);
    expect(t).not.toContain('1 d ago');
    expect(t.some((x) => x.endsWith('vs 1 d ago'))).toBe(true);
    // No dashed tick on a gauge.
    const dash = h.layer().calls('setLineDash');
    expect(dash.some((o) => Array.isArray(o.args[0]) && (o.args[0] as unknown[]).length > 0)).toBe(
      false,
    );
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
    // Each name in its foot, between min and max.
    expect(t.filter((x) => x === '0 %')).toHaveLength(3);
    // A non-OK tile's glyph before its name, in its state's text colour.
    const glyphs = h
      .layer()
      .calls('fillText')
      .filter((o) => o.args[0] === '■' || o.args[0] === '◐');
    expect(glyphs).toHaveLength(2);
    expect(glyphs.map((o) => o.fillStyle).sort()).toEqual(
      [colours.stateText.failing, colours.stateText.watch].sort(),
    );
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

// #565 part C (T22-032, T22-033): a tile on a scale of its own, and one the panel's thresholds do not judge.
describe('unit:gauge-canvas own scales', () => {
  const GIB = 2 ** 30;
  const mem = { ...tile(2, 2 * GIB, null), name: 'mem' };
  const own = (o: Partial<TileScale> = {}) => ({
    fieldFormat: {
      [mem.key]: { unit: { kind: 'bytes' } as const, decimals: null, noValue: 'n/a' },
    },
    tileScale: { [mem.key]: { scale: { min: 0, max: 4 * GIB }, ranges: [], judged: false, ...o } },
  });

  it('an unjudged gauge is neutral, without glow or bands, and says why', () => {
    const h = harness(Canvas2DEngine);
    show(h, gauge(own()), stats([mem]));
    const st = strokes(h);
    const stroke = arcStroke({ x: 0, y: 0, width: 300, height: 200 });
    const arc = st.find((o) => o.strokeStyle === colours.axisText && o.lineWidth === stroke);
    expect(arc).toBeDefined();
    expect(st.every((o) => o.shadowBlur === 0)).toBe(true);
    for (const c of [colours.state.watch, colours.state.failing, ...colours.series])
      expect(st.some((o) => o.strokeStyle === c)).toBe(false);
    expect(texts(h)).toEqual(expect.arrayContaining(['2', 'GiB', '0 B', '4 GiB']));
    expect(texts(h)).toContain('No thresholds');
  });

  it('in a grid the words stand beside the name; the judged tile keeps its state', () => {
    const h = harness(Canvas2DEngine);
    show(h, gauge(own()), stats([tile(1, 87, 'watch'), mem]), 700, 260);
    expect(texts(h)).toContain('No thresholds');
    expect(texts(h)).toContain('mem');
    expect(strokes(h).some((o) => o.strokeStyle === colours.state.watch)).toBe(true);
  });

  it('the arc is of the tile’s own range', () => {
    const at = (o: Partial<GaugeSpec>): number[] => {
      const h = harness(Canvas2DEngine);
      show(h, gauge(o), stats([mem]));
      return h
        .layer()
        .calls('arc')
        .map((c) => Number(c.args[4]));
    };
    const half = GAUGE_START + GAUGE_SWEEP / 2;
    expect(at(own({ judged: true })).some((a) => Math.abs(a - half) < 1e-6)).toBe(true);
    // On the shared scale of 0 to 100 it would be full.
    expect(at({}).some((a) => Math.abs(a - half) < 1e-6)).toBe(false);
  });

  it('a bullet without the panel’s target: neutral, no line, “No target” in its place', () => {
    const h = harness(Canvas2DEngine);
    const { thresholds, direction, ...rest } = bullet({ ranges: [], ...own() });
    expect([thresholds?.length, direction]).toEqual([1, 'below']);
    show(h, rest, stats([mem]));
    expect(texts(h)).toContain('No target');
    expect(texts(h).some((x) => x.includes('vs target'))).toBe(false);
    const fills = h
      .layer()
      .ops.filter((o) => o.op === 'fill' || o.op === 'fillRect')
      .map((o) => o.fillStyle);
    for (const c of colours.series) expect(fills).not.toContain(c);
  });

  it('a missing value reads its own text', () => {
    const h = harness(Canvas2DEngine);
    show(h, gauge(own()), stats([{ ...mem, value: NaN }]));
    expect(texts(h)).toContain('n/a');
  });
});

// #423 (T28-005, VIZ-067): a mapped value on a gauge and a bullet.
describe('unit:gauge-canvas mapped values', () => {
  const mapped = (value: number, state: StatTile['state']): StatTile => ({
    ...tile(1, value, state),
    mapped: true,
  });
  const text = (t: string) => ({
    fieldFormat: {
      [tile(1, 0, null).key]: {
        unit: PCT,
        decimals: null,
        noValue: null,
        mappings: [{ match: { kind: 'range', gte: 0 }, text: t }] as const,
      },
    },
  });

  it('the text stands whole in place of the figures; the arc, bands and scale stay by the number', () => {
    const h = harness(Canvas2DEngine);
    show(h, gauge(text('Phase 2 done')), stats([mapped(40, 'failing')]));
    expect(texts(h)).toContain('Phase 2 done');
    expect(texts(h)).toContain('■ Failing');
    expect(texts(h)).toEqual(expect.arrayContaining(['0 %', '100 %']));
    expect(strokes(h).some((o) => o.strokeStyle === colours.state.failing)).toBe(true);
    const plain = harness(Canvas2DEngine);
    show(plain, gauge(), stats([mapped(40, 'failing')]));
    const arcs = (x: Harness) =>
      x
        .layer()
        .calls('arc')
        .map((c) => c.args);
    expect(arcs(h)).toEqual(arcs(plain));
  });

  it('a mapped Unknown has its colour and its glyph', () => {
    const h = harness(Canvas2DEngine);
    show(h, gauge(), stats([mapped(40, 'unknown')]));
    expect(texts(h)).toContain('○ Unknown');
    expect(strokes(h).some((o) => o.strokeStyle === colours.state.unknown)).toBe(true);
  });

  it('a long text is cut in the dial, on a small tile and beside a bullet, never to nothing', () => {
    const cut = /^L+…$/;
    const long = text('L'.repeat(64));
    const d = stats([mapped(40, 'failing')]);
    for (const [s, w, hgt] of [
      [gauge(long), 160, 140],
      [gauge(long), 90, 40],
      [bullet(long), 300, 60],
      [bullet({ ...long, orientation: 'vertical' }), 60, 200],
    ] as const) {
      const h = harness(Canvas2DEngine);
      show(h, s, d, w, hgt);
      expect(
        texts(h).some((x) => cut.test(x)),
        `${s.kind} ${String(w)}`,
      ).toBe(true);
    }
  });
});

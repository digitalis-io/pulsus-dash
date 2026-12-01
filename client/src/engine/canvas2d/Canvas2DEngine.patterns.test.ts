/**
 * `unit:patterns-engine` (T21-003, T22 §4 as amended 2026-11-30): the Canvas 2D frame draws clean
 * fills by default and today's patterns under the "Patterns on charts" preference, redraws when it
 * changes, and draws state timeline glyphs only where they fit.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { EMPTY_COVERAGE, type CategoryRow } from '../../data/frames';
import { harness, seriesFrame } from '../../test/engineHarness';
import { setPatternsPref } from '../../theme/chartPatterns';
import { StateColours } from '../../theme/stateColours';
import type { StateTimelineSpec, VisSpec } from '../api';
import { Canvas2DEngine } from './Canvas2DEngine';

const k = (n: number): string => n.toString(16).padStart(16, '0');
const row = (n: number, value: number): CategoryRow => ({
  key: k(n),
  labels: { version: `2.${String(n)}` },
  name: `2.${String(n)}`,
  value,
  state: null,
  baseline: null,
  anomaly: null,
  members: null,
});
const PIE: VisSpec = {
  kind: 'pie',
  title: 'Versions',
  unit: { kind: 'none' },
  donut: false,
  labels: 'percent',
  ghost: false,
  anomaly: false,
};

function pie(o: { patterns?: () => boolean; media?: (q: string) => boolean } = {}) {
  const h = harness(Canvas2DEngine, o);
  h.frame.setSpec(PIE);
  h.frame.setData({
    kind: 'categories',
    categories: [30, 24, 18].map((v, i) => row(30 + i, v)),
    coverage: { ...EMPTY_COVERAGE, total: 3, drawn: 3 },
  });
  h.frame.setTimeWindow({ fromMs: 0, toMs: 1 });
  h.frame.resize(136, 136, 1);
  h.flush();
  return h;
}

afterEach(() => {
  setPatternsPref('off');
  localStorage.clear();
});

describe('unit:patterns-engine', () => {
  it('a pie has clean fills by default', () => {
    const h = pie({ media: () => false });
    expect(h.layer().calls('createPattern')).toEqual([]);
  });

  it('the preference brings the wedge patterns back, and a change redraws', () => {
    const h = pie({ media: () => false });
    setPatternsPref('on');
    h.flush();
    expect(h.layer().calls('createPattern').length).toBeGreaterThan(0);
  });

  it('forced colours turn the patterns on', () => {
    const h = pie({ media: (q) => q === '(forced-colors: active)' });
    expect(h.layer().calls('createPattern').length).toBeGreaterThan(0);
  });
});

const SPEC: StateTimelineSpec = {
  kind: 'stateTimeline',
  title: 'Health',
  unit: { kind: 'none' },
  mappings: [
    { match: { kind: 'value', value: 0 }, text: 'ok', colour: { role: 'state', state: 'ok' } },
    {
      match: { kind: 'value', value: 1 },
      text: 'failing',
      colour: { role: 'state', state: 'failing' },
    },
  ],
  showValues: 'never',
  rowHeight: 0.9,
  perPage: 20,
};

/** 200 alternating ok / failing minutes. */
const T = Array.from({ length: 200 }, (_, i) => i * 60_000);
const V = T.map((_, i) => i % 2);

function timeline(toMs: number, patterns = false) {
  const h = harness(Canvas2DEngine, { media: () => false, patterns: () => patterns });
  h.frame.setSpec(SPEC);
  h.frame.setData({ kind: 'series', stepMs: 60_000, series: [seriesFrame(k(1), T, V, {})] });
  h.frame.setTimeWindow({ fromMs: 0, toMs });
  h.frame.resize(600, 60, 1);
  h.flush();
  const glyphs = h
    .layer()
    .calls('fillText')
    // Past the label column (its worst-state glyph is at space-2).
    .filter((o) => Number(o.args[1]) > 40)
    .map((o) => String(o.args[0]))
    .filter((s) => s === StateColours.failing.glyph || s === StateColours.ok.glyph);
  return { h, glyphs };
}

describe('unit:state-glyph-fit (frame)', () => {
  it('a wide range draws clean bars: no squashed glyphs', () => {
    expect(timeline(200 * 60_000).glyphs).toEqual([]);
  });

  it('zoomed in, every run fits and has its glyph', () => {
    expect(timeline(10 * 60_000).glyphs.length).toBeGreaterThanOrEqual(9);
  });
});

// The colour bar's model and the swatch paint (T30-007): the scale of each source, ≤ 6 ticks in
// the panel unit, the bands at the plot's rows with their glyphs, the band names and the ramp's
// colour at a value; none under forced colours or series colours.
import { describe, expect, it } from 'vitest';
import type { FrameSummary, VisSpec } from '../engine/api';
import { rampColour } from '../vis/colourBy';
import { barAt, barModel, colourScaleOf, swatchPaint } from './colourScale';

const summary = (min: number, max: number, manual = false): FrameSummary =>
  ({ valueAxis: { min, max, manual } }) as unknown as FrameSummary;

const line = (extra: Partial<Extract<VisSpec, { kind: 'line' }>>): VisSpec => ({
  kind: 'line',
  title: 'T',
  unit: { kind: 'time', base: 'ms' },
  thresholds: [
    { value: 80, state: 'watch', label: '≥ 80 ms' },
    { value: 95, state: 'failing', label: '≥ 95 ms' },
  ],
  ...extra,
});

describe('colour scale (T30-007)', () => {
  it('value: the auto domain, ≤ 6 ticks in the unit, an OKLab gradient', () => {
    const spec = line({ colourBy: { d2: 'value', d3: 'value', axis: 'left' } });
    const s = colourScaleOf(spec, '2d', summary(-50, 500, true), { min: 0, max: 120 }, 'dark');
    expect(s?.source).toBe('value');
    expect(s?.domain).toEqual({ lo: 0, hi: 120 });
    if (s === null) return;
    const m = barModel(s, 200, 'ms');
    expect(m.ticks.length).toBeGreaterThan(1);
    expect(m.ticks.length).toBeLessThanOrEqual(6);
    expect(m.ticks[0]?.at).toBe(0);
    expect(m.gradient).toMatch(/^linear-gradient\(to top in oklab, /);
    expect(m.unit).toBe('ms');
    expect(swatchPaint(s, 60)).toEqual({ kind: 'colour', colour: rampColour('dark', 0.5) });
  });

  it('ticks of times say days, hours and minutes (unit:value-ticks-times)', () => {
    const of = (hi: number, height = 200) => {
      const spec = line({
        unit: { kind: 'time', base: 's' },
        thresholds: [],
        colourBy: { d2: 'value', d3: 'value', axis: 'left' },
      });
      const s = colourScaleOf(spec, '2d', summary(0, hi), null, 'dark');
      if (s === null) throw new Error('no scale');
      const m = barModel(s, height, null);
      return { labels: m.ticks.map((k) => k.label), chip: m.chip };
    };
    expect(of(5 * 86_400).labels).toEqual(['0 s', '1 d', '2 d', '3 d', '4 d', '5 d']);
    expect(of(5 * 86_400).chip).toContain('5 d');
    expect(of(3 * 3600).labels).toContain('2 h');
    expect(of(75).labels).toEqual(['0 s', '15 s', '30 s', '45 s', '60 s', '75 s']);
  });

  it('thresholds: the bands at the plot rows with glyphs, the steps as ticks, band names', () => {
    const spec = line({ colourBy: { d2: 'thresholds', d3: 'thresholds', axis: 'left' } });
    const s = colourScaleOf(spec, '2d', summary(0, 100), null, 'light');
    expect(s?.source).toBe('thresholds');
    if (s === null) return;
    const m = barModel(s, 200, null);
    expect(m.bands.map((b) => [b.state, b.from, b.to, b.glyph])).toEqual([
      ['ok', 0, 0.8, '●'],
      ['watch', 0.8, 0.95, '◐'],
      ['failing', 0.95, 1, '■'],
    ]);
    expect(m.ticks.map((k) => k.value)).toEqual([80, 95]);
    expect(m.chip).toBe('Thresholds · 3 bands');
    expect(swatchPaint(s, 85)).toEqual({ kind: 'state', state: 'watch', text: '◐ Watch ≥ 80 ms' });
    expect(swatchPaint(s, 10)).toEqual({ kind: 'state', state: 'ok', text: '● OK' });
    expect(swatchPaint(s, null)).toBeNull();
  });

  it('series + thresholds: the base band neutral with the legend swatch, the steps their states', () => {
    const spec = line({ colourBy: { d2: 'series', d3: 'seriesThresholds', axis: 'left' } });
    expect(colourScaleOf(spec, '2d', summary(0, 100), null, 'dark')).toBeNull();
    const s = colourScaleOf(spec, '3d', summary(0, 100), null, 'dark');
    expect(s?.source).toBe('thresholds');
    if (s === null) return;
    const m = barModel(s, 200, null);
    expect(m.bands.map((b) => [b.state, b.series === true, b.glyph])).toEqual([
      ['ok', true, ''],
      ['watch', false, '◐'],
      ['failing', false, '■'],
    ]);
    expect(swatchPaint(s, 10)).toBeNull();
    expect(swatchPaint(s, 85)).toEqual({ kind: 'state', state: 'watch', text: '◐ Watch ≥ 80 ms' });
  });

  it('value on a log axis: the ramp, the ticks and the caret follow the scale (T30-002)', () => {
    const spec = line({
      unit: { kind: 'none' },
      thresholds: [],
      axes: [{ side: 'left', scale: { kind: 'log', base: 10 } }],
      colourBy: { d2: 'value', d3: 'value', axis: 'left' },
    });
    const s = colourScaleOf(spec, '2d', summary(1, 10_000), null, 'dark');
    expect(s?.scale).toEqual({ kind: 'log', base: 10 });
    if (s === null) return;
    const m = barModel(s, 200, null);
    // Decades, each at its place on the log scale.
    expect(m.ticks.map((k) => k.value)).toEqual([1, 10, 100, 1000, 10_000]);
    expect(m.ticks.map((k) => Math.round(k.at * 1e9) / 1e9)).toEqual([0, 0.25, 0.5, 0.75, 1]);
    expect(swatchPaint(s, 100)).toEqual({ kind: 'colour', colour: rampColour('dark', 0.5) });
    // A value the log scale has no place for: no swatch, no caret.
    expect(swatchPaint(s, 0)).toBeNull();
    expect(barAt(s, -1)).toBeNaN();
  });

  it('thresholds on a symlog axis: the bands at the scale positions', () => {
    const spec = line({
      axes: [{ side: 'left', scale: { kind: 'symlog', linearThreshold: 1 } }],
      thresholds: [{ value: 9, state: 'watch', label: '≥ 9 ms' }],
      colourBy: { d2: 'thresholds', d3: 'thresholds', axis: 'left' },
    });
    const s = colourScaleOf(spec, '2d', summary(0, 99), null, 'dark');
    if (s === null) throw new Error('no scale');
    // s(9) = log10(10) = 1 of s(99) = log10(100) = 2.
    expect(barModel(s, 200, null).bands.map((b) => [b.state, b.from, b.to])).toEqual([
      ['ok', 0, 0.5],
      ['watch', 0.5, 1],
    ]);
  });

  it('series colours, auto in 2D and forced colours show no scale', () => {
    expect(colourScaleOf(line({}), '2d', summary(0, 1), null, 'dark')).toBeNull();
    const auto = line({ colourBy: { d2: 'series', d3: 'thresholds', axis: 'left' } });
    expect(colourScaleOf(auto, '2d', summary(0, 1), null, 'dark')).toBeNull();
    expect(colourScaleOf(auto, '3d', summary(0, 1), null, 'dark')?.source).toBe('thresholds');
    const forced = line({
      colourBy: { d2: 'series', d3: 'series', axis: 'left' },
      bandPatterns: true,
    });
    expect(colourScaleOf(forced, '2d', summary(0, 1), null, 'dark')).toBeNull();
  });
});

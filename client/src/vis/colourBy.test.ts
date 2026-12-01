// unit:colour-by (T30 §10 C1; T30-001 to T30-003): the resolver table, the ramp coordinate on
// linear, log and symlog, the band lookup above and below, the value-ramp LUT bytes (the same as the
// engine's `dash_tokens::value_ramp_lut`, both held to `engine/fixtures/colour-by.json`) and the
// ramp tokens (OKLab L monotone, ΔL ≥ 0.05).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AxisSpec, ThresholdLine } from '../engine/api';
import { valueRamp } from '../styles/tokens';
import {
  bandOf,
  bandPatternsOf,
  oklabOf,
  rampCoord,
  rampGradientStops,
  resolveColourBy,
  valueRampLut,
  type AxisScale,
} from './colourBy';
import type { Thresholds } from './thresholds';

interface Fixture {
  readonly rampCoord: readonly {
    scale: AxisScale;
    lo: number;
    hi: number;
    v: number;
    t: number;
  }[];
  readonly bands: readonly {
    direction: 'above' | 'below';
    steps: readonly { value: number; state: ThresholdLine['state'] }[];
    v: number;
    state: string;
  }[];
  readonly resolve: readonly {
    colourBy: 'auto' | 'series' | 'value' | 'thresholds' | null;
    steps: boolean;
    axes: readonly AxisSpec[];
    forced: boolean;
    want: { d2: string; d3: string; axis: string };
    bandPatterns: boolean;
  }[];
  readonly lut: { readonly dark: string; readonly light: string };
}

const fx = JSON.parse(
  readFileSync(join(__dirname, '../../../engine/fixtures/colour-by.json'), 'utf8'),
) as Fixture;

const STEPS: Thresholds = {
  direction: 'above',
  steps: [
    { value: 80, state: 'watch', label: '' },
    { value: 95, state: 'failing', label: '' },
  ],
};

const hex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

describe('unit:colour-by', () => {
  it('resolves every T30-001 row, two axes and forced colours', () => {
    expect(fx.resolve.length).toBeGreaterThanOrEqual(80);
    for (const r of fx.resolve) {
      const o = r.colourBy === null ? undefined : { colourBy: r.colourBy };
      const th = r.steps ? STEPS : null;
      const label = JSON.stringify(r);
      expect(resolveColourBy(o, th, r.axes, r.forced), label).toEqual(r.want);
      expect(bandPatternsOf(o, th, r.forced), label).toBe(r.bandPatterns);
    }
  });

  it('a threshold list of only non-finite steps has no steps beyond the base', () => {
    const th: Thresholds = {
      direction: 'above',
      steps: [{ value: NaN, state: 'watch', label: '' }],
    };
    // Without a step `auto` is the series colours in 3D too (owner decision 2026-12-01).
    expect(resolveColourBy(undefined, th, [], false)).toEqual({
      d2: 'series',
      d3: 'series',
      axis: 'left',
    });
    expect(resolveColourBy({ colourBy: 'thresholds' }, th, [], false).d2).toBe('value');
  });

  it('auto with a step is the series colours and the thresholds above them in 3D', () => {
    const th: Thresholds = {
      direction: 'above',
      steps: [{ value: 50, state: 'watch', label: 'Busy' }],
    };
    expect(resolveColourBy(undefined, th, [], false)).toEqual({
      d2: 'series',
      d3: 'seriesThresholds',
      axis: 'left',
    });
    expect(resolveColourBy({ colourBy: 'thresholds' }, th, [], false).d3).toBe('thresholds');
    expect(resolveColourBy({ colourBy: 'series' }, th, [], false).d3).toBe('series');
    expect(resolveColourBy(undefined, th, [], true).d3).toBe('series');
  });

  it('rampCoord follows linear, log and symlog scales (TS = Rust on the fixture)', () => {
    expect(fx.rampCoord.length).toBeGreaterThanOrEqual(8);
    for (const r of fx.rampCoord) {
      expect(rampCoord(r.v, r.scale, { lo: r.lo, hi: r.hi }), JSON.stringify(r)).toBeCloseTo(
        r.t,
        12,
      );
    }
    // The T30 §10 C1 cases by name.
    expect(rampCoord(25, { kind: 'linear' }, { lo: 0, hi: 100 })).toBe(0.25);
    expect(rampCoord(10, { kind: 'log', base: 10 }, { lo: 1, hi: 1000 })).toBeCloseTo(1 / 3, 12);
    expect(rampCoord(0, { kind: 'symlog', constant: 1 }, { lo: -9, hi: 9 })).toBe(0.5);
    expect(rampCoord(7, { kind: 'linear' }, { lo: 7, hi: 7 })).toBe(0.5);
    expect(rampCoord(NaN, { kind: 'linear' }, { lo: 0, hi: 1 })).toBeNaN();
  });

  it('a value takes the band of the most severe step it crosses, below mirrored', () => {
    for (const r of fx.bands) {
      const lines = r.steps.map((s) => ({ ...s, label: '' }));
      expect(bandOf(r.v, lines, r.direction), JSON.stringify(r)).toBe(r.state);
    }
  });

  it('the value-ramp LUT bytes equal the fixture (and the engine) in both themes', () => {
    for (const theme of ['dark', 'light'] as const) {
      const lut = valueRampLut(theme);
      expect(lut).toHaveLength(256 * 4);
      expect(hex(lut), theme).toBe(fx.lut[theme]);
      // Texel 0 and 255 are the end tokens.
      expect(hex(lut.subarray(0, 3))).toBe(valueRamp[theme][0].slice(1).toLowerCase());
      expect(hex(lut.subarray(1020, 1023))).toBe(valueRamp[theme][4].slice(1).toLowerCase());
    }
  });

  it('the Canvas 2D gradient takes 64 stops of the LUT, bottom (lo) to top (hi)', () => {
    const stops = rampGradientStops('dark', 64);
    expect(stops).toHaveLength(64);
    expect(stops[0]).toEqual({ offset: 0, colour: valueRamp.dark[0].toLowerCase() });
    expect(stops[63]).toEqual({ offset: 1, colour: valueRamp.dark[4].toLowerCase() });
  });

  it('the ramp tokens are ordered by OKLab lightness: rising on dark, falling on light, ΔL ≥ 0.05', () => {
    for (const theme of ['dark', 'light'] as const) {
      const ls = valueRamp[theme].map((h) => oklabOf(h)[0]);
      expect(ls).toHaveLength(5);
      for (let i = 1; i < ls.length; i++) {
        const d = (ls[i] ?? 0) - (ls[i - 1] ?? 0);
        const step = theme === 'dark' ? d : -d;
        expect(step, `${theme} ${String(i)}`).toBeGreaterThanOrEqual(0.05);
      }
    }
  });
});

// unit:hover-emphasis (#535): a line's hovered series in the Canvas 2D layer, by the pointer's
// nearest line or the host's key (`setEmphasis`): 1.5× wider over the others composited once at
// 60 %; a selection wins; the pick within 8 CSS px names it on the hover (`lane`).
import { describe, expect, it } from 'vitest';
import { size } from '../../styles/tokens';
import type { FrameSummary, HoverEvent, VisSpec } from '../api';
import { harness, pointer, seriesData, seriesFrame, type Harness } from '../../test/engineHarness';
import { last, xOf } from '../../test/cameraKit';
import type { RecordedOp } from '../../test/recordingContext';
import { Canvas2DEngine } from './Canvas2DEngine';
import { HOVER_DIMMED, HOVER_WIDTH_SCALE, type PickModel } from './draw';
import { nearestLine, PICK_LINE_PX } from './pick';
import { seriesColourIndex, themeColours } from './palette';

const K1 = '00000000000000a1';
const K2 = '00000000000000a2';
const W = { fromMs: 0, toMs: 60_000 };
const NONE = { kind: 'none' } as const;
const C = themeColours('dark');
const colourOf = (key: string): string => C.series[seriesColourIndex({ key, labels: {} })] ?? '';
const ts = Array.from({ length: 61 }, (_, i) => i * 1_000);
const LINE: VisSpec = { kind: 'line', title: 'T', unit: NONE };
const LINES = seriesData(
  seriesFrame(
    K1,
    ts,
    ts.map(() => 30),
  ),
  seriesFrame(
    K2,
    ts,
    ts.map(() => 10),
  ),
);
const LW = size['chart-line'];

function frame(): Harness {
  const h = harness(Canvas2DEngine);
  h.frame.setSpec(LINE);
  h.frame.setData(LINES);
  h.frame.setTimeWindow(W);
  h.frame.resize(400, 200, 1);
  h.flush();
  return h;
}

/** The CSS y of value `v` on the summary's value axis. */
function yOf(s: FrameSummary, v: number): number {
  const a = s.valueAxis;
  if (a === null) throw new Error('no value axis');
  return s.plot.y + (1 - (v - a.min) / (a.max - a.min)) * s.plot.height;
}

/** The layer's and the scratch's ops of the next frame after `act`. */
function opsAfter(h: Harness, act: () => void): { layer: RecordedOp[]; scratch: RecordedOp[] } {
  h.layer().clearOps();
  h.scratch().clearOps();
  act();
  h.flush();
  return { layer: [...h.layer().ops], scratch: [...h.scratch().ops] };
}

const strokesOf = (ops: readonly RecordedOp[], key: string): RecordedOp[] =>
  ops.filter((o) => o.op === 'stroke' && o.strokeStyle === colourOf(key));

const lastHover = (h: Harness): HoverEvent | null => h.hover.at(-1) ?? null;

describe('unit:hover-emphasis', () => {
  it('the pointer on a line names it and draws it 1.5× wider over the others at 60 %', () => {
    const h = frame();
    const s = last(h);
    const ops = opsAfter(h, () => {
      pointer(h.canvas, 'pointermove', xOf(s, 20_500), yOf(s, 10) + 3);
    });
    const hv = lastHover(h);
    expect(hv !== null && 'lane' in hv ? hv.lane : undefined).toBe(K2);
    // K1 on the scratch at alpha 1, composited once at 60 % before K2's wider stroke.
    expect(strokesOf(ops.scratch, K1).every((o) => o.globalAlpha === 1)).toBe(true);
    expect(strokesOf(ops.scratch, K1).length).toBeGreaterThan(0);
    const composite = ops.layer.findIndex(
      (o) => o.op === 'drawImage' && o.globalAlpha === HOVER_DIMMED,
    );
    const k2 = ops.layer.findIndex(
      (o) =>
        o.op === 'stroke' &&
        o.strokeStyle === colourOf(K2) &&
        o.lineWidth === LW * HOVER_WIDTH_SCALE &&
        o.globalAlpha === 1,
    );
    expect(composite).toBeGreaterThanOrEqual(0);
    expect(k2).toBeGreaterThan(composite);
    expect(strokesOf(ops.layer, K1)).toEqual([]);
  });

  it('away from every line: no lane, the plain layer; the same line again redraws nothing', () => {
    const h = frame();
    const s = last(h);
    pointer(h.canvas, 'pointermove', xOf(s, 20_500), yOf(s, 10));
    h.flush();
    const same = opsAfter(h, () => {
      pointer(h.canvas, 'pointermove', xOf(s, 21_500), yOf(s, 10) - 1);
    });
    expect(same.layer.some((o) => o.op === 'stroke')).toBe(false);
    const away = opsAfter(h, () => {
      pointer(h.canvas, 'pointermove', xOf(s, 20_500), yOf(s, 20));
    });
    const hv = lastHover(h);
    expect(hv !== null && 'lane' in hv).toBe(false);
    expect(strokesOf(away.layer, K1).every((o) => o.lineWidth === LW && o.globalAlpha === 1)).toBe(
      true,
    );
    expect(strokesOf(away.layer, K2).every((o) => o.lineWidth === LW)).toBe(true);
    expect(away.layer.some((o) => o.op === 'drawImage' && o.globalAlpha === HOVER_DIMMED)).toBe(
      false,
    );
  });

  it('with one dot the nearest line in reach stands out too, and nothing beyond it', () => {
    const h = frame();
    h.frame.setOneDot?.(true);
    const s = last(h);
    const at = (dy: number) =>
      opsAfter(h, () => {
        pointer(h.canvas, 'pointermove', xOf(s, 20_500), yOf(s, 10) + dy);
      });
    const near = strokesOf(at(20).layer, K2);
    expect(near.some((o) => o.lineWidth === LW * HOVER_WIDTH_SCALE)).toBe(true);
    const hv = lastHover(h);
    expect(hv !== null && 'nearest' in hv ? [hv.lane, hv.nearest] : []).toEqual([undefined, K2]);
    const far = strokesOf(at(-41).layer, K2);
    expect(far.length).toBeGreaterThan(0);
    expect(far.every((o) => o.lineWidth === LW)).toBe(true);
  });

  it('moves in one burst are one pick and one draw, where the last of them is', () => {
    const h = frame();
    const s = last(h);
    const before = h.hover.length;
    const ops = opsAfter(h, () => {
      for (let t = 5_000; t <= 40_000; t += 1_000)
        pointer(h.canvas, 'pointermove', xOf(s, t), yOf(s, t < 40_000 ? 30 : 10));
    });
    expect(h.hover.length - before).toBe(1);
    const hv = lastHover(h);
    expect(hv?.tMs).toBe(40_000);
    expect(hv !== null && 'lane' in hv ? hv.lane : undefined).toBe(K2);
    expect(strokesOf(ops.layer, K2).length).toBeGreaterThan(0);
    expect(strokesOf(ops.layer, K1)).toEqual([]);
  });

  it("the host's key (a legend row) emphasises its line; null clears it", () => {
    const h = frame();
    const on = opsAfter(h, () => {
      h.frame.setEmphasis?.(K1);
    });
    expect(strokesOf(on.layer, K1).some((o) => o.lineWidth === LW * HOVER_WIDTH_SCALE)).toBe(true);
    expect(strokesOf(on.scratch, K2).length).toBeGreaterThan(0);
    const off = opsAfter(h, () => {
      h.frame.setEmphasis?.(null);
    });
    expect(strokesOf(off.layer, K1).every((o) => o.lineWidth === LW)).toBe(true);
    expect(strokesOf(off.layer, K2).length).toBeGreaterThan(0);
  });

  it('an active selection wins over the hover', () => {
    const h = frame();
    h.frame.setSelection({ keys: [K1], fromMs: null, toMs: null });
    h.flush();
    const s = last(h);
    const ops = opsAfter(h, () => {
      pointer(h.canvas, 'pointermove', xOf(s, 20_500), yOf(s, 10));
    });
    const wide = ops.layer.filter(
      (o) => o.op === 'stroke' && o.lineWidth === LW * HOVER_WIDTH_SCALE,
    );
    expect(wide).toEqual([]);
    expect(ops.layer.some((o) => o.op === 'drawImage' && o.globalAlpha === HOVER_DIMMED)).toBe(
      false,
    );
  });
});

describe('unit:hover-pick (nearestLine)', () => {
  const plot = { x: 0, width: 600 };
  const v = { lo: 0, hi: 60_000 };
  const t = Float64Array.from(ts);
  const pick: Extract<PickModel, { kind: 'line' }> = {
    kind: 'line',
    ref: t,
    series: [
      { key: K1, labels: {}, timestamps: t, values: Float64Array.from(ts, (x) => x / 2_000) },
      { key: K2, labels: {}, timestamps: t, values: Float64Array.from(ts, () => 20) },
    ],
    y: (x) => 300 - x * 10,
  };
  const y = pick.y;

  it('picks the line under the pointer within 8 CSS px, between samples too', () => {
    expect(nearestLine(pick, plot, v, { x: 105, y: y(5.25) + 3 })).toBe(K1);
    expect(nearestLine(pick, plot, v, { x: 105, y: y(20) - 6 })).toBe(K2);
    expect(nearestLine(pick, plot, v, { x: 105, y: y(20) - PICK_LINE_PX - 1 })).toBeNull();
  });

  it('where lines cross, the earlier series; beside it, the nearer', () => {
    expect(nearestLine(pick, plot, v, { x: 400, y: y(20) })).toBe(K1);
    expect(nearestLine(pick, plot, v, { x: 410, y: y(20) })).toBe(K2);
  });

  it('skips missing samples and an empty plot', () => {
    const gap: Extract<PickModel, { kind: 'line' }> = {
      ...pick,
      series: [{ key: K1, labels: {}, timestamps: t, values: Float64Array.from(ts, () => NaN) }],
    };
    expect(nearestLine(gap, plot, v, { x: 105, y: y(0) })).toBeNull();
    expect(nearestLine(pick, { x: 0, width: 0 }, v, { x: 105, y: y(20) })).toBeNull();
  });
});

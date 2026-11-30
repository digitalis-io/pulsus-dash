/**
 * Value axes (T27-006; #408): stubs, so the tests compile (tests first).
 */
import type { AxisScale, AxisSpec, TimeWindow, ValueRange } from '../engine/api';
import { valueTicks } from '../engine/canvas2d/valueTicks';

export const LINEAR: AxisScale = Object.freeze({ kind: 'linear' });

export function toScale(v: number, _s: AxisScale): number {
  return v;
}

export function powScale(_base: 2 | 10, k: number): number {
  return k;
}

export interface AxisModel {
  readonly scale: AxisScale;
  readonly min: number;
  readonly max: number;
  readonly lo: number;
  readonly hi: number;
  readonly ticks: readonly number[];
  readonly at: readonly number[];
  readonly fixed: boolean;
}

export interface AxisInput {
  readonly spec: AxisSpec | null;
  readonly pin: ValueRange | null;
  readonly extent: { readonly min: number; readonly max: number } | null;
  readonly positive: { readonly min: number; readonly max: number } | null;
  readonly height: number;
  readonly labelHeight: number;
  readonly base: 1000 | 1024;
}

export function resolveAxis(input: AxisInput): AxisModel {
  const vt = valueTicks(
    Math.min(0, input.extent?.min ?? 0),
    input.extent?.max ?? 0,
    input.height,
    input.labelHeight,
    input.base,
  );
  return {
    scale: LINEAR,
    min: vt.min,
    max: vt.max,
    lo: vt.min,
    hi: vt.max,
    ticks: vt.ticks,
    at: vt.ticks,
    fixed: false,
  };
}

export function plotUnits(v: number, _axis: AxisModel, _left: AxisModel): number {
  return v;
}

export function axisExclusions(
  _series: readonly { readonly ts: Float64Array; readonly vs: Float64Array }[],
  _w: TimeWindow,
  _axis: AxisModel,
): { nonPositive: number; outside: number } {
  return { nonPositive: 0, outside: 0 };
}

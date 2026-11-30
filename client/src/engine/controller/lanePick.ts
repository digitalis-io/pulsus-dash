/** Stub until the lane pick lands. */
import type { Pose, Stage3d } from './view3dMath';

export interface LaneSeries {
  readonly key: string;
  readonly timestamps: ArrayLike<number>;
  readonly values: ArrayLike<number>;
}

export function pickLane(
  _pose: Pose,
  _s: Stage3d,
  _domain: { readonly min: number; readonly max: number },
  _w: { readonly fromMs: number; readonly toMs: number },
  _series: readonly LaneSeries[],
  _depth: number,
  _at: { readonly x: number; readonly y: number },
): { key: string; tMs: number; value: number } | null {
  return null;
}

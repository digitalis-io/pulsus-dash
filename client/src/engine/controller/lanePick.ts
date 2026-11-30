/**
 * The waterfall's lane pick (owner direction, #69 Part 1; T27 §4.3, VIZ-085): a click on a lane of
 * the 3D line selects that series. Each series' lane k sits at world z = k · depth / (n − 1) (the
 * engine's `plan_lanes` without a right axis); its samples are projected through the pose and the
 * nearest polyline within `PICK_PX` wins, with its nearest sample.
 */
import { project, type Pose, type Stage3d } from './view3dMath';

export interface LaneSeries {
  readonly key: string;
  readonly timestamps: ArrayLike<number>;
  readonly values: ArrayLike<number>;
}

/** How near a lane's line the pointer must be, CSS px. */
export const PICK_PX = 8;

/** Distance from `p` to the segment a–b, and where along it (0..1). */
function toSegment(
  p: { x: number; y: number },
  a: { x: number; y: number },
  b: { x: number; y: number },
): [number, number] {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const u = l2 > 0 ? Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
  return [Math.hypot(p.x - (a.x + u * dx), p.y - (a.y + u * dy)), u];
}

export function pickLane(
  pose: Pose,
  s: Stage3d,
  domain: { readonly min: number; readonly max: number },
  w: { readonly fromMs: number; readonly toMs: number },
  series: readonly LaneSeries[],
  depth: number,
  at: { readonly x: number; readonly y: number },
): { key: string; tMs: number; value: number } | null {
  const a = s.plot.width / s.plot.height;
  const span = w.toMs - w.fromMs;
  const vspan = domain.max - domain.min;
  if (!(span > 0) || !(vspan > 0) || series.length === 0) return null;
  const step = series.length > 1 ? depth / (series.length - 1) : 0;
  let best: { d: number; key: string; tMs: number; value: number } | null = null;
  for (const [k, sr] of series.entries()) {
    const z = k * step;
    let prev: { x: number; y: number; t: number; v: number } | null = null;
    for (let i = 0; i < sr.timestamps.length; i++) {
      const t = sr.timestamps[i] ?? NaN;
      const v = sr.values[i] ?? NaN;
      if (!Number.isFinite(t) || !Number.isFinite(v)) {
        prev = null;
        continue;
      }
      const q = project(pose, s, [((t - w.fromMs) / span) * a, (v - domain.min) / vspan, z]);
      if (q === null) {
        prev = null;
        continue;
      }
      const cur = { x: q.x, y: q.y, t, v };
      if (prev !== null) {
        const [d, u] = toSegment(at, prev, cur);
        if (d <= PICK_PX && (best === null || d < best.d)) {
          const near = u < 0.5 ? prev : cur;
          best = { d, key: sr.key, tMs: near.t, value: near.v };
        }
      }
      prev = cur;
    }
  }
  return best === null ? null : { key: best.key, tMs: best.tMs, value: best.value };
}

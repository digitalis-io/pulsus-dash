/**
 * The 3D camera's arithmetic on the main thread (#69 Part 1, plan §3.2), the same as
 * `dash-scene::camera`'s: the world box x ∈ [0, a], y ∈ [0, 1], z ∈ [0, depth] (a = plot width /
 * height; one world unit is the plot's height), an orbit pose about a target, and the map of a
 * world point to the canvas (CSS px). The worker composes the same transform in f64 from the View
 * record; the main thread needs it for the dolly about the pointer and the default pose's fit.
 */

export interface Pose {
  /** Radians about +y; 0 looks along +z (into the lanes). */
  readonly yaw: number;
  /** Radians; positive looks down. */
  readonly pitch: number;
  readonly distance: number;
  readonly target: readonly [number, number, number];
  readonly projection:
    | { readonly kind: 'perspective'; readonly fovY: number }
    | { readonly kind: 'orthographic'; readonly halfHeight: number }
    /** The line's default (#69 Part 1): orthographic with depth sheared up and to the right. */
    | { readonly kind: 'oblique'; readonly halfHeight: number }
    /**
     * The perspective view (owner decision 2026-11-30): perspective with the pitch as a vertical
     * lens shift, so vertical lines stay vertical (`dash-scene` `Projection::Upright`).
     */
    | { readonly kind: 'upright'; readonly fovY: number };
  /** The box's depth, world units. */
  readonly depth: number;
}

export interface Stage3d {
  readonly css: { readonly w: number; readonly h: number };
  readonly plot: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

type V3 = readonly [number, number, number];

const DEG = Math.PI / 180;
export const DEFAULT_FOV = 45 * DEG;
export const DEFAULT_YAW = -30 * DEG;
export const DEFAULT_PITCH = 20 * DEG;
/** The orbit's pitch range (plan §3.6). */
export const PITCH_MIN = -10 * DEG;
export const PITCH_MAX = 89 * DEG;

const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];

/** The camera's right, up and forward axes (yaw about +y, then pitch about the camera's x). */
export function basis(p: Pose): { r: V3; u: V3; f: V3 } {
  const [cy, sy, cp, sp] = [Math.cos(p.yaw), Math.sin(p.yaw), Math.cos(p.pitch), Math.sin(p.pitch)];
  // R_y(yaw) · R_x(pitch) applied to the unit axes.
  const r: V3 = [cy, 0, -sy];
  const u: V3 = [sy * sp, cp, cy * sp];
  const f: V3 = [sy * cp, -sp, cy * cp];
  return { r, u, f };
}

/** The pose's half-height at the target. */
export function scale(p: Pose): number {
  return p.projection.kind === 'perspective' || p.projection.kind === 'upright'
    ? p.distance * Math.tan(p.projection.fovY / 2)
    : p.projection.halfHeight;
}

/** The upright view's level basis, eye and lens shift (`dash-scene` `Pose::of`). */
function upright(p: Pose & { projection: { kind: 'upright'; fovY: number } }) {
  const { f } = basis(p);
  const eye = sub(p.target, mul(f, p.distance));
  const level = basis({ ...p, pitch: 0 });
  const t = Math.tan(p.projection.fovY / 2);
  return { eye, ...level, t, shift: Math.tan(p.pitch) / t };
}

/**
 * How far the deepest lane sits up and to the right of the front lane in the oblique pose, as a
 * share of the front lane's height and width (`dash-scene` `oblique_rise`; owner decision
 * 2026-11-30): more for a deeper box (more lanes).
 */
export function obliqueRise(depth: number): number {
  return Math.min(0.6, Math.max(0.2, 0.15 + 0.12 * depth)) * squeeze(depth, WATERFALL_SQUEEZE);
}

/** The share of the earlier lane step the waterfall keeps for a few lanes (`dash-scene`). */
export const WATERFALL_SQUEEZE = 0.28;
/** The share of the earlier floor depth the perspective view keeps for a few lanes. */
export const FLOOR_SQUEEZE = 1 / 3;
/** `box_depth(200)`: from here a fleet keeps the earlier spacing. */
const FLEET_DEPTH = 2.8404371;

/** `few` up to nine lanes (a box depth of 1.6), rising to 1 at two hundred (`dash-scene`). */
export function squeeze(depth: number, few: number): number {
  const t = Math.min(1, Math.max(0, (depth - 1.6) / (FLEET_DEPTH - 1.6)));
  return few + (1 - few) * t;
}

/** The perspective view's depth scale of the world box (`dash-scene` `floor_z_scale`). */
export function floorZScale(depth: number): number {
  return squeeze(depth, FLOOR_SQUEEZE);
}

/**
 * The oblique shear per unit of depth, in plot widths (x) and plot heights (y) (`dash-scene`
 * `oblique_shear`): world x moves `shear[0] · a` per unit of depth.
 */
export function obliqueShear(depth: number): readonly [number, number] {
  const d = Math.max(depth, 1e-6);
  return [obliqueRise(depth) / d, obliqueRiseY(depth) / d];
}

/**
 * How far the deepest lane sits above the front lane, as a share of a lane's height (`dash-scene`
 * `oblique_rise_y`): the lanes get shorter with more of them.
 */
export function obliqueRiseY(depth: number): number {
  return Math.min(3, Math.max(0.3, 0.25 + 0.5 * depth)) * squeeze(depth, WATERFALL_SQUEEZE);
}

/** The oblique pose's vertical scale against its horizontal one (the lanes' amplitude). */
function stretchOf(p: Pose): number {
  return p.projection.kind === 'oblique'
    ? (1 + obliqueRise(p.depth)) / (1 + obliqueRiseY(p.depth))
    : 1;
}

/**
 * `world` sheared by the pose's oblique shear, or squeezed in depth by the perspective view's
 * `floorZScale` (unchanged for the other projections).
 */
function sheared(p: Pose, a: number, w: V3): V3 {
  if (p.projection.kind === 'upright') return [w[0], w[1], w[2] * floorZScale(p.depth)];
  if (p.projection.kind !== 'oblique') return w;
  const [sx, sy] = obliqueShear(p.depth);
  return [w[0] + sx * a * w[2], w[1] + sy * w[2], w[2]];
}

/** The inverse of `sheared` for a point (`point`) or a direction. */
function unsheared(p: Pose, a: number, w: V3): V3 {
  if (p.projection.kind === 'upright') return [w[0], w[1], w[2] / floorZScale(p.depth)];
  if (p.projection.kind !== 'oblique') return w;
  const [sx, sy] = obliqueShear(p.depth);
  return [w[0] - sx * a * w[2], w[1] - sy * w[2], w[2]];
}

/** The eye of a perspective pose (null: orthographic). */
export function eye(p: Pose): V3 | null {
  if (p.projection.kind !== 'perspective' && p.projection.kind !== 'upright') return null;
  return sub(p.target, mul(basis(p).f, p.distance));
}

/** World → CSS px of the canvas; null behind the eye. */
export function project(
  pose: Pose,
  s: Stage3d,
  world: readonly [number, number, number],
): { x: number; y: number } | null {
  const a = s.plot.width / s.plot.height;
  const { r, u, f } = basis(pose);
  let nx: number;
  let ny: number;
  if (pose.projection.kind === 'upright') {
    const v = upright({ ...pose, projection: pose.projection });
    // The world box squeezed in depth (owner decision 2026-11-30).
    const d = sub(sheared(pose, a, world), v.eye);
    const z = dot(d, v.f);
    if (z <= 1e-9) return null;
    nx = dot(d, v.r) / (z * v.t * a);
    ny = dot(d, v.u) / (z * v.t) + v.shift;
  } else if (pose.projection.kind === 'perspective') {
    const e = eye(pose);
    if (e === null) return null;
    const d = sub(world, e);
    const z = dot(d, f);
    if (z <= 1e-9) return null;
    const t = Math.tan(pose.projection.fovY / 2);
    nx = dot(d, r) / (z * t * a);
    ny = dot(d, u) / (z * t);
  } else {
    const d = sub(sheared(pose, a, world), pose.target);
    const h = pose.projection.halfHeight;
    nx = dot(d, r) / (h * a);
    ny = (dot(d, u) * stretchOf(pose)) / h;
  }
  return {
    x: s.plot.x + ((nx + 1) / 2) * s.plot.width,
    y: s.plot.y + ((1 - ny) / 2) * s.plot.height,
  };
}

/** The ray through CSS point `at`: its origin and unit direction, in world. */
export function ray(
  pose: Pose,
  s: Stage3d,
  at: { readonly x: number; readonly y: number },
): {
  o: V3;
  d: V3;
} {
  const a = s.plot.width / s.plot.height;
  const nx = ((at.x - s.plot.x) / s.plot.width) * 2 - 1;
  const ny = 1 - ((at.y - s.plot.y) / s.plot.height) * 2;
  const { r, u, f } = basis(pose);
  if (pose.projection.kind === 'upright') {
    const v = upright({ ...pose, projection: pose.projection });
    const dir = unsheared(
      pose,
      a,
      add(add(v.f, mul(v.r, nx * v.t * a)), mul(v.u, (ny - v.shift) * v.t)),
    );
    const n = Math.hypot(...dir);
    return { o: unsheared(pose, a, v.eye), d: mul(dir, 1 / n) };
  }
  if (pose.projection.kind === 'perspective') {
    const t = Math.tan(pose.projection.fovY / 2);
    const dir = add(add(f, mul(r, nx * t * a)), mul(u, ny * t));
    const n = Math.hypot(...dir);
    return { o: eye(pose) ?? pose.target, d: mul(dir, 1 / n) };
  }
  const h = pose.projection.halfHeight;
  const o = add(add(pose.target, mul(r, nx * h * a)), mul(u, (ny * h) / stretchOf(pose)));
  // In the oblique pose the ray is a straight line in the sheared space: back to world.
  const d = unsheared(pose, a, f);
  const n = Math.hypot(...d);
  return { o: unsheared(pose, a, sub(o, mul(f, 10))), d: mul(d, 1 / n) };
}

/** Where the ray through `at` meets the plane z = 0 (the front lane); null when it does not. */
export function rayToPlane(
  pose: Pose,
  s: Stage3d,
  at: { readonly x: number; readonly y: number },
): [number, number, number] | null {
  const { o, d } = ray(pose, s, at);
  if (Math.abs(d[2]) < 1e-9) return null;
  const k = -o[2] / d[2];
  if (k <= 0) return null;
  const p = add(o, mul(d, k));
  return [p[0], p[1], 0];
}

/** The pose dollied by `factor` about world point `h`: `h` stays where it is on the canvas. */
export function dollyAbout(p: Pose, h: V3, factor: number): Pose {
  const target = add(h, mul(sub(p.target, h), factor));
  if (p.projection.kind === 'perspective' || p.projection.kind === 'upright') {
    return { ...p, target: [target[0], target[1], target[2]], distance: p.distance * factor };
  }
  return {
    ...p,
    target: [target[0], target[1], target[2]],
    projection: { kind: p.projection.kind, halfHeight: p.projection.halfHeight * factor },
  };
}

/** The default pose (T27-012): perspective 45°, yaw −30°, pitch 20°, the box's centre, the
 * distance at which every corner is inside 92 % of the plot. */
export function defaultPose(s: Stage3d, depth: number): Pose {
  const a = s.plot.width / s.plot.height;
  const base: Pose = {
    yaw: DEFAULT_YAW,
    pitch: DEFAULT_PITCH,
    distance: 1,
    target: [a / 2, 0.5, depth / 2],
    projection: { kind: 'perspective', fovY: DEFAULT_FOV },
    depth,
  };
  const corners: V3[] = [];
  for (const x of [0, a])
    for (const y of [0, 1]) for (const z of [0, depth]) corners.push([x, y, z]);
  const fits = (d: number): boolean => {
    const p = { ...base, distance: d };
    return corners.every((c) => {
      const q = project(p, s, c);
      if (q === null) return false;
      const nx = ((q.x - s.plot.x) / s.plot.width) * 2 - 1;
      const ny = 1 - ((q.y - s.plot.y) / s.plot.height) * 2;
      return Math.abs(nx) <= 0.92 && Math.abs(ny) <= 0.92;
    });
  };
  let lo = 0.01;
  let hi = 1000;
  for (let i = 0; i < 64; i++) {
    const mid = 0.5 * (lo + hi);
    if (fits(mid)) hi = mid;
    else lo = mid;
  }
  return { ...base, distance: hi };
}

/**
 * The line's default pose (owner decision 2026-11-30; T27 §4.3, VIZ-085): an oblique waterfall.
 * No rotation; the sheared box fills the plot, the front lane's bottom left at the plot's bottom
 * left and the deepest lane's top right at its top right (`dash-scene` `OrbitCamera::oblique_pose`).
 */
export function obliquePose(s: Stage3d, depth: number): Pose {
  const a = s.plot.width / s.plot.height;
  const rx = obliqueRise(depth);
  const w = a * (1 + rx);
  const h = 1 + obliqueRiseY(depth);
  const half = (1 + rx) / 2;
  return {
    yaw: 0,
    pitch: 0,
    distance: 1,
    target: [w / 2, h / 2, 0],
    projection: { kind: 'oblique', halfHeight: half },
    depth,
  };
}

/** The perspective view's camera (`dash-scene` `FLOOR_*`; owner decision 2026-11-30). */
export const FLOOR_PITCH = 20 * DEG;
export const FLOOR_YAW = 10 * DEG;
export const FLOOR_FOV = 24 * DEG;

/** The box's corners' NDC bounds under `p`; null when one is behind the eye. */
function ndcBounds(
  p: Pose,
  s: Stage3d,
  a: number,
): { lo: [number, number]; hi: [number, number] } | null {
  const lo: [number, number] = [Infinity, Infinity];
  const hi: [number, number] = [-Infinity, -Infinity];
  for (const x of [0, a])
    for (const y of [0, 1])
      for (const z of [0, p.depth]) {
        const q = project(p, s, [x, y, z]);
        if (q === null) return null;
        const nx = ((q.x - s.plot.x) / s.plot.width) * 2 - 1;
        const ny = 1 - ((q.y - s.plot.y) / s.plot.height) * 2;
        lo[0] = Math.min(lo[0], nx);
        lo[1] = Math.min(lo[1], ny);
        hi[0] = Math.max(hi[0], nx);
        hi[1] = Math.max(hi[1], ny);
      }
  return { lo, hi };
}

/** The smallest distance at which the box is inside `margin` of the plot (bisection). */
function fitDistance(base: Pose, s: Stage3d, a: number, margin: number): number {
  const fits = (d: number): boolean => {
    const b = ndcBounds({ ...base, distance: d }, s, a);
    return b !== null && Math.max(-b.lo[0], b.hi[0], -b.lo[1], b.hi[1]) <= margin;
  };
  let lo = 0.01;
  let hi = 1000;
  for (let i = 0; i < 64; i++) {
    const mid = 0.5 * (lo + hi);
    if (fits(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

/**
 * The line's perspective view (owner decision 2026-11-30; T27 §4.3): a level floor that recedes in
 * depth, seen from slightly above, the box centred and fitted to fill the plot (`dash-scene`
 * `OrbitCamera::floor_pose`).
 */
export function floorPose(s: Stage3d, depth: number): Pose {
  const a = s.plot.width / s.plot.height;
  let p: Pose = {
    yaw: FLOOR_YAW,
    pitch: FLOOR_PITCH,
    distance: 1,
    target: [a / 2, 0.5, (depth * floorZScale(depth)) / 2],
    projection: { kind: 'upright', fovY: FLOOR_FOV },
    depth,
  };
  for (let i = 0; i < 8; i++) {
    p = { ...p, distance: fitDistance(p, s, a, 1) };
    const b = ndcBounds(p, s, a);
    if (b === null) break;
    const cx = (b.lo[0] + b.hi[0]) / 2;
    const cy = (b.lo[1] + b.hi[1]) / 2;
    const sc = scale(p);
    const { r, u } = basis(p);
    p = { ...p, target: add(add(p.target, mul(r, cx * sc * a)), mul(u, cy * sc)) };
  }
  return { ...p, distance: fitDistance(p, s, a, 1) };
}

/**
 * The share of the data box's extent kept in view on each axis by the pan's clamp (owner decision
 * 2026-12-01, T27 §4.3): of its width and of its height, or of the plot's where the box is larger.
 */
export const PAN_KEEP = 0.2;

/**
 * The view-plane axes a pan moves the target along, and the world units per CSS px at the
 * target's depth along each. The upright view's image plane is level (its pitch is a lens shift):
 * it pans along its level right and world up, at the target's level depth.
 */
function panAxes(p: Pose, s: Stage3d): { r: V3; u: V3; kx: number; ky: number } {
  if (p.projection.kind === 'upright') {
    const { r, u } = basis({ ...p, pitch: 0 });
    const k =
      (2 * p.distance * Math.cos(p.pitch) * Math.tan(p.projection.fovY / 2)) / s.plot.height;
    return { r, u, kx: k, ky: k };
  }
  const { r, u } = basis(p);
  const k = (2 * scale(p)) / s.plot.height;
  return { r, u, kx: k, ky: k / stretchOf(p) };
}

/**
 * The pose panned by (dx, dy) CSS px (owner decision 2026-12-01, T27 §4.3): the camera and its
 * target move together, parallel to the view plane, so every point at the target's depth moves
 * by exactly (dx, dy) on the canvas; the angles, distance and projection are unchanged
 * (`dash-scene` `OrbitCamera::pan`).
 */
export function panPose(p: Pose, s: Stage3d, dx: number, dy: number): Pose {
  const { r, u, kx, ky } = panAxes(p, s);
  const t = add(sub(p.target, mul(r, dx * kx)), mul(u, dy * ky));
  return { ...p, target: [t[0], t[1], t[2]] };
}

/**
 * How far `p` is short of the pan's clamp: the largest shortfall, in NDC, of the box's visible
 * extent on either axis against `PAN_KEEP` of its extent (capped at the plot's); 0 when it keeps
 * enough in view, or when a corner is behind the eye (the eye in or at the box).
 */
export function panShortfall(p: Pose, s: Stage3d): number {
  const b = ndcBounds(p, s, s.plot.width / s.plot.height);
  if (b === null) return 0;
  let worst = 0;
  for (const i of [0, 1] as const) {
    const span = b.hi[i] - b.lo[i];
    const seen = Math.max(0, Math.min(b.hi[i], 1) - Math.max(b.lo[i], -1));
    worst = Math.max(worst, PAN_KEEP * Math.min(span, 2) - seen);
  }
  return worst;
}

/**
 * `panPose` held by the clamp: each axis of the step goes as far as it can (bisection) without
 * leaving less than `PAN_KEEP` of the box in view, or, for a view already past it, without
 * leaving less than it had; so a pan into the clamp slides along it.
 */
export function panClamped(p: Pose, s: Stage3d, dx: number, dy: number): Pose {
  let out = p;
  for (const [ex, ey] of [
    [dx, 0],
    [0, dy],
  ] as const) {
    if (ex === 0 && ey === 0) continue;
    const allowed = Math.max(0, panShortfall(out, s)) + 1e-9;
    const fits = (t: number): boolean =>
      panShortfall(panPose(out, s, ex * t, ey * t), s) <= allowed;
    if (fits(1)) {
      out = panPose(out, s, ex, ey);
      continue;
    }
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 30; i++) {
      const mid = 0.5 * (lo + hi);
      if (fits(mid)) lo = mid;
      else hi = mid;
    }
    if (lo > 0) out = panPose(out, s, ex * lo, ey * lo);
  }
  return out;
}

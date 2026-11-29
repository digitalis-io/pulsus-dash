/**
 * The 3D camera's arithmetic on the main thread (#69 Part 1, plan §3.2), the same as
 * `dash-scene::camera`'s.
 */
export interface Pose {
  readonly yaw: number;
  readonly pitch: number;
  readonly distance: number;
  readonly target: readonly [number, number, number];
  readonly projection:
    | { readonly kind: 'perspective'; readonly fovY: number }
    | { readonly kind: 'orthographic'; readonly halfHeight: number };
  readonly depth: number;
}

export interface Stage3d {
  readonly css: { readonly w: number; readonly h: number };
  readonly plot: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

export function project(
  pose: Pose,
  s: Stage3d,
  world: readonly [number, number, number],
): { x: number; y: number } | null {
  void pose;
  void s;
  void world;
  return null;
}

export function rayToPlane(
  pose: Pose,
  s: Stage3d,
  at: { readonly x: number; readonly y: number },
): [number, number, number] | null {
  void pose;
  void s;
  void at;
  return null;
}

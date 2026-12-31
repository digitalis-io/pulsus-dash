/**
 * How a hand moves a standing scene of boxes (ADR-0100): turn, move and near, pure. The engine
 * counts distances in the one at which the scene fits, so nothing here knows the scene.
 */
import { BOX_FOV, BOX_HOME, type BoxesSpec, type BoxPose, type Point3 } from '../engine/boxes';

/** Radians a px. */
const TURN = 0.005;
/** From nearly level to nearly straight down: the underside of a box is never drawn. */
const PITCH_MIN = 0.12;
const PITCH_MAX = 1.5;
const NEAR = 0.12;
const FAR = 2.5;
/** The scene's middle stays about in sight. */
const REACH = 0.6;
const TAN = Math.tan(BOX_FOV / 2);

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

export const homeOf = (s: BoxesSpec): BoxPose => ({ ...BOX_HOME, ...s.home });

export const turned = (p: BoxPose, dx: number, dy: number): BoxPose => ({
  ...p,
  yaw: p.yaw - dx * TURN,
  pitch: clamp(p.pitch + dy * TURN, PITCH_MIN, PITCH_MAX),
});

/** The target `right` and `up` further, in the plane of the canvas. */
function shifted(p: BoxPose, right: number, up: number): Point3 {
  const [sy, cy] = [Math.sin(p.yaw), Math.cos(p.yaw)];
  const [sp, cp] = [Math.sin(p.pitch), Math.cos(p.pitch)];
  const [x, y, z] = p.target;
  return [
    clamp(x + cy * right - sy * sp * up, -REACH, REACH),
    clamp(y + cp * up, -REACH, REACH),
    clamp(z - sy * right - cy * sp * up, -REACH, REACH),
  ];
}

/** Moved by px on a canvas `high` px high: what is at the target's distance stays under the hand. */
export function moved(p: BoxPose, dx: number, dy: number, high: number): BoxPose {
  const k = (2 * TAN * p.distance) / Math.max(high, 1);
  return { ...p, target: shifted(p, -dx * k, dy * k) };
}

/** `factor` times as far, the point under `x`, `y` (px from the canvas's middle) staying there. */
export function nearer(p: BoxPose, factor: number, x: number, y: number, high: number): BoxPose {
  const distance = clamp(p.distance * factor, NEAR, FAR);
  const k = (2 * TAN * (p.distance - distance)) / Math.max(high, 1);
  return { ...p, distance, target: shifted(p, x * k, -y * k) };
}

/** Between two poses. */
export function between(a: BoxPose, b: BoxPose, k: number): BoxPose {
  const mix = (x: number, y: number): number => x + (y - x) * k;
  return {
    yaw: mix(a.yaw, b.yaw),
    pitch: mix(a.pitch, b.pitch),
    distance: mix(a.distance, b.distance),
    target: [
      mix(a.target[0], b.target[0]),
      mix(a.target[1], b.target[1]),
      mix(a.target[2], b.target[2]),
    ],
  };
}

import { describe, expect, it } from 'vitest';
import { BOX_FOV, BOX_HOME, type BoxPose, type Point3 } from '../engine/boxes';
import { between, homeOf, moved, nearer, turned } from './boxCamera';
import { mapScene } from '../dev/boxScenes';

const HIGH = 600;

/** Where the engine puts a place (`dash-scene` `BoxCamera`, standing), px from the canvas's middle. */
function shown(p: BoxPose, at: Point3): [number, number] {
  const [sy, cy, sp, cp] = [Math.sin(p.yaw), Math.cos(p.yaw), Math.sin(p.pitch), Math.cos(p.pitch)];
  const d = at.map((v, i) => v - (p.target[i] ?? 0)) as [number, number, number];
  const dot = (v: Point3): number => v[0] * d[0] + v[1] * d[1] + v[2] * d[2];
  const right = dot([cy, 0, -sy]);
  const up = dot([-sy * sp, cp, -cy * sp]);
  const away = p.distance + dot([-sy * cp, -sp, -cy * cp]);
  const k = HIGH / 2 / Math.tan(BOX_FOV / 2) / away;
  return [right * k, -up * k];
}

const POSES: BoxPose[] = [
  BOX_HOME,
  { yaw: 1.1, pitch: 0.9, distance: 0.6, target: [0.1, -0.05, 0.2] },
  { yaw: -2.4, pitch: 0.2, distance: 1.7, target: [0, 0.1, 0] },
];

describe('a hand on a scene of boxes', () => {
  it('moving keeps what is at the target under the hand', () => {
    for (const p of POSES) {
      const now = shown(moved(p, 37, -21, HIGH), p.target);
      expect(now[0]).toBeCloseTo(37, 6);
      expect(now[1]).toBeCloseTo(-21, 6);
    }
  });

  it('coming nearer keeps the point under the pointer', () => {
    for (const p of POSES) {
      // The point of the target's plane that is under (120, -80).
      const under = moved(p, -120, 80, HIGH).target;
      expect(shown(p, under)[0]).toBeCloseTo(120, 6);
      const q = nearer(p, 0.7, 120, -80, HIGH);
      expect(q.distance).toBeCloseTo(p.distance * 0.7, 9);
      const at = shown(q, under);
      expect(at[0]).toBeCloseTo(120, 6);
      expect(at[1]).toBeCloseTo(-80, 6);
    }
  });

  it('never goes under the floor, through it, or out of sight', () => {
    let p = BOX_HOME;
    for (let i = 0; i < 200; i++) p = turned(p, 3, -40);
    expect(p.pitch).toBeCloseTo(0.12);
    for (let i = 0; i < 200; i++) p = turned(p, 0, 40);
    expect(p.pitch).toBeCloseTo(1.5);
    for (let i = 0; i < 200; i++) p = nearer(p, 0.5, 300, 300, HIGH);
    expect(p.distance).toBeCloseTo(0.12);
    for (let i = 0; i < 200; i++) p = moved(nearer(p, 2, 0, 0, HIGH), 500, 500, HIGH);
    expect(p.distance).toBeCloseTo(2.5);
    for (const v of p.target) expect(Math.abs(v)).toBeLessThanOrEqual(0.6);
  });

  it('starts from the home of the scene', () => {
    const home = homeOf(mapScene('dark').spec);
    expect(home).toMatchObject({ yaw: -0.5, pitch: 0.36, distance: 1, target: [0, 0, 0] });
    const p = POSES[1] ?? BOX_HOME;
    expect(between(p, home, 0)).toEqual(p);
    expect(between(p, home, 1).yaw).toBeCloseTo(home.yaw, 12);
  });
});

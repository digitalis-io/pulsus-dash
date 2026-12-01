/**
 * unit:oblique-pose and unit:floor-pose, client side (owner decision 2026-11-30; T27 §4.3,
 * VIZ-085): the view controller's default 3D pose of a line is the oblique waterfall that fills the
 * plot (`dash-scene` `OrbitCamera::oblique_pose`); the Perspective look is a level floor seen from
 * slightly above (`OrbitCamera::floor_pose`). The morph heads to the look's pose, a double-click
 * returns there after an orbit, and the toggle switches the reset pose.
 */
import { describe, expect, it } from 'vitest';
import { ViewController, type ViewClock, type ViewRecord } from './view';
import { boxDepth } from './view';
import {
  basis,
  floorPose,
  floorZScale,
  obliquePose,
  obliqueRiseY,
  project,
  rayToPlane,
} from './view3dMath';

const STAGE = {
  css: { w: 1000, h: 600 },
  plot: { x: 60, y: 10, width: 920, height: 560 },
};
const A = STAGE.plot.width / STAGE.plot.height;

function clock(): ViewClock & { advance(ms: number): void } {
  let now = 0;
  const pending = new Map<number, (t: number) => void>();
  let next = 1;
  const c = {
    now: () => now,
    frame(cb: (t: number) => void): number {
      pending.set(next, cb);
      return next++;
    },
    cancel(id: number): void {
      pending.delete(id);
    },
    advance(ms: number): void {
      const end = now + ms;
      while (now < end) {
        now = Math.min(end, now + 1000 / 60);
        const due = [...pending.values()];
        pending.clear();
        for (const cb of due) cb(now);
      }
    },
  };
  return c;
}

describe('unit:oblique-pose (client)', () => {
  it('fills the plot: the front lane bottom left, the deepest lane top right, equal steps', () => {
    for (const lanes of [2, 4, 30, 200]) {
      const d = boxDepth(lanes);
      const p = obliquePose(STAGE, d);
      expect(p.projection.kind).toBe('oblique');
      expect([p.yaw, p.pitch]).toEqual([0, 0]);
      const at = (x: number, y: number, z: number) => {
        const q = project(p, STAGE, [x, y, z]);
        if (q === null) throw new Error('behind');
        return q;
      };
      const bl = at(0, 0, 0);
      expect(bl.x).toBeCloseTo(STAGE.plot.x, 6);
      expect(bl.y).toBeCloseTo(STAGE.plot.y + STAGE.plot.height, 6);
      const tr = at(A, 1, d);
      expect(tr.x).toBeCloseTo(STAGE.plot.x + STAGE.plot.width, 6);
      expect(tr.y).toBeCloseTo(STAGE.plot.y, 6);
      const step = d / (lanes - 1);
      const l0 = at(0.7, 0.4, 0);
      const l1 = at(0.7, 0.4, step);
      const l2 = at(0.7, 0.4, 2 * step);
      expect(l1.x - l0.x).toBeGreaterThan(0);
      expect(l1.y - l0.y).toBeLessThan(0);
      if (lanes > 2) {
        expect(l2.x - l1.x).toBeCloseTo(l1.x - l0.x, 9);
        expect(l2.y - l1.y).toBeCloseTo(l1.y - l0.y, 9);
      }
      // A pointer on the front lane finds its point on z = 0.
      const h = rayToPlane(p, STAGE, at(0.9, 0.6, 0));
      expect(h?.[0]).toBeCloseTo(0.9, 9);
      expect(h?.[1]).toBeCloseTo(0.6, 9);
    }
  });

  it('the perspective look stands on a level floor that fills the plot', () => {
    const d = boxDepth(4);
    const p = floorPose(STAGE, d);
    expect(p.projection.kind).toBe('upright');
    expect(p.pitch * (180 / Math.PI)).toBeGreaterThanOrEqual(20);
    expect(p.pitch * (180 / Math.PI)).toBeLessThanOrEqual(25);
    // The eye above the floor.
    const { f } = basis(p);
    expect(p.target[1] - f[1] * p.distance).toBeGreaterThan(0);
    const at = (x: number, y: number, z: number) => {
      const q = project(p, STAGE, [x, y, z]);
      if (q === null) throw new Error('behind');
      return q;
    };
    // The value axis (the front lane's left edge) is exactly vertical.
    expect(at(0, 1, 0).x).toBeCloseTo(at(0, 0, 0).x, 9);
    // A pointer on the front lane finds its point on z = 0.
    const h = rayToPlane(p, STAGE, at(0.9, 0.6, 0));
    expect(h?.[0]).toBeCloseTo(0.9, 9);
    expect(h?.[1]).toBeCloseTo(0.6, 9);
    // The floor recedes: the back edge higher and narrower than the front.
    expect(at(0, 0, d).y).toBeLessThan(at(0, 0, 0).y);
    expect(at(A, 0, d).x - at(0, 0, d).x).toBeLessThan(at(A, 0, 0).x - at(0, 0, 0).x);
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const x of [0, A])
      for (const y of [0, 1])
        for (const z of [0, d]) {
          const q = at(x, y, z);
          [x0, y0, x1, y1] = [
            Math.min(x0, q.x),
            Math.min(y0, q.y),
            Math.max(x1, q.x),
            Math.max(y1, q.y),
          ];
        }
    expect(x0).toBeGreaterThanOrEqual(STAGE.plot.x - 0.5);
    expect(x1).toBeLessThanOrEqual(STAGE.plot.x + STAGE.plot.width + 0.5);
    expect(y0).toBeGreaterThanOrEqual(STAGE.plot.y - 0.5);
    expect(y1).toBeLessThanOrEqual(STAGE.plot.y + STAGE.plot.height + 0.5);
    expect(Math.max((x1 - x0) / STAGE.plot.width, (y1 - y0) / STAGE.plot.height)).toBeGreaterThan(
      0.98,
    );
  });

  it('the morph heads to the look and a double-click returns there; the toggle switches it', () => {
    const c = clock();
    const sent: ViewRecord[] = [];
    const looks: string[] = [];
    const vc = new ViewController(
      {
        send: (r) => sent.push(r),
        emit: (s) => looks.push(s.style),
        stage: () => STAGE,
        lanes: () => 4,
      },
      { clock: c, reducedMotion: () => false },
    );
    vc.toggle();
    c.advance(100);
    expect(sent.at(-1)?.pose.projection.kind).toBe('oblique');
    c.advance(300);
    const home = sent.at(-1)?.pose;
    expect(home?.projection.kind).toBe('oblique');
    // The waterfall's camera is fixed (owner decision 2026-11-30): a drag leaves it.
    vc.orbit(150, -60);
    c.advance(20);
    expect(sent.at(-1)?.pose).toEqual(home);
    // Perspective: the floor pose at once, the reset pose too; back to the waterfall.
    vc.setStyle('perspective');
    c.advance(20);
    const floor = sent.at(-1)?.pose;
    expect(floor?.projection.kind).toBe('upright');
    expect(looks.at(-1)).toBe('perspective');
    vc.orbit(-80, 30);
    c.advance(20);
    vc.reset();
    c.advance(20);
    expect(sent.at(-1)?.pose).toEqual(floor);
    vc.setStyle('waterfall');
    c.advance(20);
    expect(sent.at(-1)?.pose).toEqual(home);
    expect(vc.state().style).toBe('waterfall');
  });
});

describe('the squeeze (client)', () => {
  it('matches dash-scene: 28 % of the step and a third of the floor for a few lanes, none for a fleet', () => {
    const d4 = boxDepth(4);
    expect(obliqueRiseY(d4) / Math.min(3, Math.max(0.3, 0.25 + 0.5 * d4))).toBeCloseTo(0.28, 9);
    expect(floorZScale(d4)).toBeCloseTo(1 / 3, 9);
    expect(floorZScale(boxDepth(1808))).toBeCloseTo(1, 6);
  });
});

/**
 * unit:oblique-pose, client side (#69 Part 1, owner direction; T27 §4.3, VIZ-085): the view
 * controller's default 3D pose of a line is the oblique waterfall, the same as `dash-scene`'s
 * `OrbitCamera::oblique_pose`: no rotation, x and y parallel to the screen, each lane stepped up and
 * to the right by the same offset, the box inside the plot; the morph heads there and a
 * double-click returns there after an orbit.
 */
import { describe, expect, it } from 'vitest';
import { ViewController, type ViewClock, type ViewRecord } from './view';
import { OBLIQUE_RISE, obliquePose, project, rayToPlane } from './view3dMath';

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
  it('keeps x and y parallel to the screen and steps lanes up and right equally', () => {
    const p = obliquePose(STAGE, 1);
    expect(p.projection.kind).toBe('oblique');
    expect([p.yaw, p.pitch]).toEqual([0, 0]);
    const at = (x: number, y: number, z: number) => {
      const q = project(p, STAGE, [x, y, z]);
      if (q === null) throw new Error('behind');
      return q;
    };
    for (const z of [0, 0.5, 1]) {
      expect(at(0.2, 0.3, z).y).toBeCloseTo(at(1.4, 0.3, z).y, 9);
      expect(at(0.2, 0.3, z).x).toBeCloseTo(at(0.2, 0.9, z).x, 9);
    }
    const lanes = [0, 1, 2, 3].map((k) => at(0.7, 0.4, k / 3));
    const dx = (lanes[1]?.x ?? 0) - (lanes[0]?.x ?? 0);
    const dy = (lanes[1]?.y ?? 0) - (lanes[0]?.y ?? 0);
    expect(dx).toBeGreaterThan(0);
    expect(dy).toBeLessThan(0);
    for (let k = 1; k < 3; k++) {
      expect((lanes[k + 1]?.x ?? 0) - (lanes[k]?.x ?? 0)).toBeCloseTo(dx, 9);
      expect((lanes[k + 1]?.y ?? 0) - (lanes[k]?.y ?? 0)).toBeCloseTo(dy, 9);
    }
    // The back of the box rises OBLIQUE_RISE plot heights (in world units) above the front.
    const rise = (at(0.7, 0.4, 0).y - at(0.7, 0.4, 1).y) / (at(0, 1, 0).y - at(0, 0, 0).y);
    expect(-rise).toBeCloseTo(OBLIQUE_RISE, 9);
    for (const x of [0, A]) {
      for (const y of [0, 1]) {
        for (const z of [0, 1]) {
          const q = at(x, y, z);
          expect(q.x).toBeGreaterThanOrEqual(STAGE.plot.x);
          expect(q.x).toBeLessThanOrEqual(STAGE.plot.x + STAGE.plot.width);
          expect(q.y).toBeGreaterThanOrEqual(STAGE.plot.y);
          expect(q.y).toBeLessThanOrEqual(STAGE.plot.y + STAGE.plot.height);
        }
      }
    }
    // A pointer on the front lane finds its point on z = 0.
    const h = rayToPlane(p, STAGE, at(0.9, 0.6, 0));
    expect(h?.[0]).toBeCloseTo(0.9, 9);
    expect(h?.[1]).toBeCloseTo(0.6, 9);
  });

  it('the morph heads to the oblique pose and a double-click returns there after an orbit', () => {
    const c = clock();
    const sent: ViewRecord[] = [];
    const vc = new ViewController(
      { send: (r) => sent.push(r), emit: () => undefined, stage: () => STAGE, lanes: () => 4 },
      { clock: c, reducedMotion: () => false },
    );
    vc.toggle();
    c.advance(100);
    expect(sent.at(-1)?.pose.projection.kind).toBe('oblique');
    c.advance(300);
    const home = sent.at(-1)?.pose;
    expect(home?.projection.kind).toBe('oblique');
    vc.orbit(150, -60);
    c.advance(20);
    expect(sent.at(-1)?.pose).not.toEqual(home);
    vc.reset();
    c.advance(20);
    expect(sent.at(-1)?.pose).toEqual(home);
  });
});

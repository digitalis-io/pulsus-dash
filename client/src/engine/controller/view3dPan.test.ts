/**
 * unit:view3d-pan (owner request 2026-12-01; T27 §4.3): the 3D pan translates the camera and its
 * target together in the view plane. The point grabbed at the target's depth stays under the
 * pointer (1:1), the angle and distance never change, the pan is clamped so at least 20 % of the
 * data box stays in view on each axis, Shift + an arrow pans 5 % of the view, the reset clears it,
 * and the Waterfall look's camera stays fixed.
 */
import { describe, expect, it } from 'vitest';
import { ViewController, type ViewClock, type ViewRecord } from './view';
import {
  PAN_KEEP,
  basis,
  defaultPose,
  floorPose,
  floorZScale,
  panPose,
  project,
  ray,
  type Pose,
  type Stage3d,
} from './view3dMath';

const STAGE: Stage3d = {
  css: { w: 1000, h: 600 },
  plot: { x: 60, y: 10, width: 920, height: 560 },
};
const DEPTH = 1.6;

type V3 = readonly [number, number, number];

/** The world point under CSS point `at` at the target's depth (the plane the pan moves). */
function grab(p: Pose, at: { x: number; y: number }): V3 {
  // The upright view's image plane is level (its pitch is a lens shift): its forward is level.
  const { f } = basis(p.projection.kind === 'upright' ? { ...p, pitch: 0 } : p);
  const r = ray(p, STAGE, at);
  // `ray` answers in world; the upright pose's target is in its depth-squeezed space.
  const zs = p.projection.kind === 'upright' ? floorZScale(p.depth) : 1;
  const o: V3 = [r.o[0], r.o[1], r.o[2] * zs];
  const d: V3 = [r.d[0], r.d[1], r.d[2] * zs];
  const t = p.target;
  const k =
    ((t[0] - o[0]) * f[0] + (t[1] - o[1]) * f[1] + (t[2] - o[2]) * f[2]) /
    (d[0] * f[0] + d[1] * f[1] + d[2] * f[2]);
  return [o[0] + d[0] * k, o[1] + d[1] * k, (o[2] + d[2] * k) / zs];
}

/** The box's per-axis share of NDC overlap against its extent (capped at the view's). */
function coverage(p: Pose): [number, number] {
  const a = STAGE.plot.width / STAGE.plot.height;
  const lo = [Infinity, Infinity];
  const hi = [-Infinity, -Infinity];
  for (const x of [0, a])
    for (const y of [0, 1])
      for (const z of [0, p.depth]) {
        const q = project(p, STAGE, [x, y, z]);
        if (q === null) throw new Error('behind the eye');
        const n = [
          ((q.x - STAGE.plot.x) / STAGE.plot.width) * 2 - 1,
          1 - ((q.y - STAGE.plot.y) / STAGE.plot.height) * 2,
        ];
        for (const i of [0, 1]) {
          lo[i] = Math.min(lo[i] ?? 0, n[i] ?? 0);
          hi[i] = Math.max(hi[i] ?? 0, n[i] ?? 0);
        }
      }
  return [0, 1].map((i) => {
    const l = lo[i] ?? 0;
    const h = hi[i] ?? 0;
    return Math.max(0, Math.min(h, 1) - Math.max(l, -1)) / Math.min(h - l, 2);
  }) as [number, number];
}

function clock(): ViewClock & { advance(ms: number): void } {
  let now = 0;
  const pending = new Map<number, (t: number) => void>();
  let next = 1;
  return {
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
}

function in3d(look: 'waterfall' | 'perspective') {
  const c = clock();
  const sent: ViewRecord[] = [];
  const vc = new ViewController(
    {
      send: (r) => sent.push(r),
      emit: () => undefined,
      stage: () => ({ ...STAGE, depth: DEPTH }),
      lanes: () => 9,
    },
    { clock: c, reducedMotion: () => false },
  );
  vc.setStyle(look);
  vc.toggle();
  c.advance(500);
  const home = sent.at(-1)?.pose;
  if (home === undefined) throw new Error('no pose');
  const last = (): Pose => {
    const p = sent.at(-1)?.pose;
    if (p === undefined) throw new Error('no pose');
    return p;
  };
  return { c, sent, vc, home, last };
}

const POSES: [string, Pose][] = [
  ['perspective', defaultPose(STAGE, DEPTH)],
  ['upright (the Perspective look)', floorPose(STAGE, DEPTH)],
  [
    'orthographic',
    { ...defaultPose(STAGE, DEPTH), projection: { kind: 'orthographic', halfHeight: 0.8 } },
  ],
];

describe('unit:view3d-pan', () => {
  for (const [name, pose] of POSES) {
    it(`${name}: the grabbed point stays under the pointer; angle and distance unchanged`, () => {
      for (const [at, dx, dy] of [
        [{ x: 520, y: 290 }, 37, -21],
        [{ x: 300, y: 120 }, -140, 85],
        [{ x: 800, y: 450 }, 3.5, 0.25],
      ] as const) {
        const w = grab(pose, at);
        const before = project(pose, STAGE, w);
        if (before === null) throw new Error('behind the eye');
        expect(before.x).toBeCloseTo(at.x, 6);
        expect(before.y).toBeCloseTo(at.y, 6);
        const next = panPose(pose, STAGE, dx, dy);
        const after = project(next, STAGE, w);
        if (after === null) throw new Error('behind the eye');
        expect(after.x).toBeCloseTo(at.x + dx, 6);
        expect(after.y).toBeCloseTo(at.y + dy, 6);
        expect(next.yaw).toBe(pose.yaw);
        expect(next.pitch).toBe(pose.pitch);
        expect(next.distance).toBe(pose.distance);
        expect(next.projection).toEqual(pose.projection);
      }
    });
  }

  it('the controller pans 1:1 and keeps the orbit angles and distance', () => {
    const { c, vc, home, last } = in3d('perspective');
    const at = { x: 500, y: 300 };
    const w = grab(home, at);
    vc.pan(40, -25);
    c.advance(20);
    const p = last();
    const q = project(p, STAGE, w);
    if (q === null) throw new Error('behind the eye');
    expect(q.x).toBeCloseTo(540, 6);
    expect(q.y).toBeCloseTo(275, 6);
    expect([p.yaw, p.pitch, p.distance]).toEqual([home.yaw, home.pitch, home.distance]);
  });

  it(`the clamp keeps at least ${PAN_KEEP * 100} % of the box in view on each axis`, () => {
    const { c, vc, last } = in3d('perspective');
    for (const [dx, dy] of [
      [100_000, 0],
      [-200_000, 0],
      [0, 100_000],
      [0, -200_000],
      [90_000, 70_000],
      [-90_000, -70_000],
    ] as const) {
      vc.reset();
      c.advance(20);
      for (let k = 0; k < 4; k++) vc.pan(dx / 4, dy / 4);
      c.advance(20);
      const [cx, cy] = coverage(last());
      expect(cx).toBeGreaterThanOrEqual(PAN_KEEP - 1e-6);
      expect(cy).toBeGreaterThanOrEqual(PAN_KEEP - 1e-6);
      // The pan stops near the edge: never more than the clamp asks for.
      expect(Math.min(cx, cy)).toBeLessThan(PAN_KEEP + 0.05);
      // And it comes straight back.
      const held = last();
      vc.pan(-Math.sign(dx) * 20, -Math.sign(dy) * 20);
      c.advance(20);
      expect(last().target).not.toEqual(held.target);
    }
  });

  it('a diagonal pan at the edge slides along it', () => {
    const { c, vc, last } = in3d('perspective');
    vc.pan(100_000, 0);
    c.advance(20);
    const edge = last();
    vc.pan(50, 40);
    c.advance(20);
    const slid = last();
    expect(slid.target).not.toEqual(edge.target);
    const [cx] = coverage(slid);
    expect(cx).toBeGreaterThanOrEqual(PAN_KEEP - 1e-6);
  });

  it('Shift + an arrow pans 5 % of the view; reset clears the pan', () => {
    const { c, vc, home, last } = in3d('perspective');
    const at = { x: 500, y: 300 };
    const w = grab(home, at);
    // → moves the view right: the scene shifts left by 5 % of the plot's width.
    vc.panStep(1, 0);
    c.advance(20);
    let q = project(last(), STAGE, w);
    expect(q?.x).toBeCloseTo(at.x - 0.05 * STAGE.plot.width, 6);
    expect(q?.y).toBeCloseTo(at.y, 6);
    // ↑ moves the view up: the scene shifts down by 5 % of the plot's height.
    vc.panStep(0, -1);
    c.advance(20);
    q = project(last(), STAGE, w);
    expect(q?.y).toBeCloseTo(at.y + 0.05 * STAGE.plot.height, 6);
    vc.reset();
    c.advance(20);
    expect(last()).toEqual(home);
  });

  it('the Waterfall look ignores every pan', () => {
    const { c, sent, vc, home } = in3d('waterfall');
    const n = sent.length;
    expect(vc.pan(40, 25)).toBe(false);
    expect(vc.panStep(1, 0)).toBe(false);
    c.advance(50);
    expect(sent.length).toBe(n);
    expect(sent.at(-1)?.pose).toEqual(home);
  });

  it('a pan in the Perspective look reports that it moved', () => {
    const { vc } = in3d('perspective');
    expect(vc.pan(10, 0)).toBe(true);
  });
});

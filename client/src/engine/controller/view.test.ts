/**
 * unit:view-controller (#69 Part 1, plan §3.6, §5; T27-012, VL-016, T02-021): the 2D ↔ 3D state
 * machine on a fake clock. The morph reaches p = 1 at 300 ms (`motion.morph-3d`); `T` mid-morph
 * reverses from the current p; reduced motion cuts in one frame both ways; data arriving during a
 * morph is held to its end; a dolly about the pointer keeps the z = 0 point under it within 1 px
 * over 100 wheel steps.
 */
import { describe, expect, it } from 'vitest';
import { ViewController, type ViewClock, type ViewRecord } from './view';
import { project, rayToPlane, scale } from './view3dMath';

const STAGE = {
  css: { w: 1000, h: 600 },
  plot: { x: 0, y: 0, width: 1000, height: 600 },
};

/** A clock whose animation frames run when the test advances it. */
function fakeClock(): ViewClock & { advance(ms: number): void; frames: number } {
  let now = 0;
  let next = 1;
  const pending = new Map<number, (t: number) => void>();
  const c = {
    frames: 0,
    now: () => now,
    frame(cb: (t: number) => void): number {
      const id = next++;
      pending.set(id, cb);
      return id;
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
        for (const cb of due) {
          c.frames += 1;
          cb(now);
        }
      }
    },
  };
  return c;
}

function controller(reduced = false) {
  const clock = fakeClock();
  const sent: ViewRecord[] = [];
  const views: { view: '2d' | '3d'; p: number }[] = [];
  const vc = new ViewController(
    {
      send: (r) => sent.push(r),
      emit: (s) => views.push({ view: s.view, p: s.p }),
      stage: () => STAGE,
      lanes: () => 4,
    },
    { clock, reducedMotion: () => reduced },
  );
  return { vc, clock, sent, views };
}

describe('unit:view-controller', () => {
  it('morphs in over 300 ms and out again', () => {
    const { vc, clock, sent } = controller();
    vc.toggle();
    clock.advance(150);
    const mid = sent.at(-1);
    expect(mid?.mode).toBe('morph');
    expect(mid?.p).toBeGreaterThan(0.3);
    expect(mid?.p).toBeLessThan(0.7);
    clock.advance(160);
    expect(sent.at(-1)?.mode).toBe('orbit');
    expect(sent.at(-1)?.p).toBe(1);
    expect(vc.state().view).toBe('3d');
    vc.toggle();
    clock.advance(310);
    expect(sent.at(-1)?.mode).toBe('flat');
    expect(vc.state()).toEqual({ view: '2d', p: 0, style: 'waterfall' });
  });

  it('T at p = 0.4 reverses from 0.4', () => {
    const { vc, clock, sent } = controller();
    vc.toggle();
    clock.advance(120);
    const at = sent.at(-1)?.p ?? 0;
    expect(at).toBeGreaterThan(0.35);
    expect(at).toBeLessThan(0.45);
    vc.toggle();
    clock.advance(1000 / 60);
    const after = sent.at(-1)?.p ?? 1;
    expect(after).toBeLessThan(at);
    expect(after).toBeGreaterThan(at - 0.1);
    clock.advance(at * 300);
    expect(sent.at(-1)?.mode).toBe('flat');
  });

  it('reduced motion cuts in one frame, both ways', () => {
    const { vc, clock, sent } = controller(true);
    vc.toggle();
    clock.advance(1000 / 60);
    expect(clock.frames).toBe(1);
    expect(sent.map((r) => r.mode)).toEqual(['orbit']);
    vc.toggle();
    clock.advance(1000 / 60);
    expect(sent.map((r) => r.mode)).toEqual(['orbit', 'flat']);
  });

  it('holds data that arrives during a morph until it ends', () => {
    const { vc, clock } = controller();
    let applied = 0;
    expect(vc.hold(() => (applied += 1))).toBe(false);
    expect(applied).toBe(0);
    vc.toggle();
    clock.advance(50);
    expect(vc.hold(() => (applied += 1))).toBe(true);
    clock.advance(100);
    expect(applied).toBe(0);
    clock.advance(200);
    expect(applied).toBe(1);
  });

  it('a dolly keeps the z = 0 point under the pointer within 1 px over 100 steps', () => {
    const { vc, clock, sent } = controller(true);
    // The perspective look: the waterfall's camera is fixed (owner decision 2026-11-30).
    vc.setStyle('perspective');
    vc.toggle();
    clock.advance(20);
    const at = { x: 610, y: 260 };
    const pose0 = sent.at(-1)?.pose;
    if (pose0 === undefined) throw new Error('no pose');
    const hit = rayToPlane(pose0, STAGE, at);
    if (hit === null) throw new Error('the pointer misses z = 0');
    for (let k = 0; k < 100; k++) {
      vc.wheel(at.x, at.y, k % 3 === 2 ? 40 : -60);
      clock.advance(1000 / 60);
    }
    const pose = sent.at(-1)?.pose;
    if (pose === undefined) throw new Error('no pose');
    // The oblique default dollies its half-height (orthographic); a perspective pose its distance.
    expect(scale(pose)).not.toBe(scale(pose0));
    const p = project(pose, STAGE, hit);
    if (p === null) throw new Error('behind the eye');
    expect(Math.hypot(p.x - at.x, p.y - at.y)).toBeLessThan(1);
  });

  it('orbit clamps the pitch and a double-click restores the default pose', () => {
    const { vc, clock, sent } = controller(true);
    // The perspective look: the waterfall's camera is fixed (owner decision 2026-11-30).
    vc.setStyle('perspective');
    vc.toggle();
    clock.advance(20);
    const def = sent.at(-1)?.pose;
    vc.orbit(0, -100_000);
    clock.advance(20);
    expect(sent.at(-1)?.pose.pitch).toBeCloseTo((89 * Math.PI) / 180, 9);
    vc.orbit(0, 100_000);
    clock.advance(20);
    expect(sent.at(-1)?.pose.pitch).toBeCloseTo((-10 * Math.PI) / 180, 9);
    vc.reset();
    clock.advance(20);
    expect(sent.at(-1)?.pose).toEqual(def);
  });

  for (const [name, move] of [
    [
      'orbit',
      (vc: ViewController) => {
        vc.orbit(120, -40);
      },
    ],
    [
      'pan',
      (vc: ViewController) => {
        vc.pan(80, 30);
      },
    ],
    [
      'dolly',
      (vc: ViewController) => {
        vc.wheel(400, 300, -300);
      },
    ],
  ] as const) {
    it(`a reversed morph out after ${name} keeps its target pose (no jump)`, () => {
      const { vc, clock, sent } = controller();
      vc.toggle();
      clock.advance(320);
      move(vc);
      clock.advance(20);
      const moved = sent.at(-1)?.pose;
      vc.toggle();
      clock.advance(100);
      const out = sent.at(-1);
      expect(out?.mode).toBe('morph');
      expect(out?.pose).toEqual(moved);
      // T again: back towards 3D, still on the pose the morph out left from.
      vc.toggle();
      clock.advance(1000 / 60);
      const back = sent.at(-1);
      expect(back?.mode).toBe('morph');
      expect(back?.pose).toEqual(moved);
      clock.advance(400);
      expect(sent.at(-1)?.mode).toBe('orbit');
      expect(sent.at(-1)?.pose).toEqual(moved);
    });
  }

  it('a cut during a morph releases the data held for it', () => {
    const { vc, clock } = controller();
    const applied: number[] = [];
    vc.toggle();
    clock.advance(100);
    expect(vc.hold(() => applied.push(1))).toBe(true);
    vc.set('2d', 'cut');
    clock.advance(1000 / 60);
    expect(applied).toEqual([1]);
    expect(vc.state()).toEqual({ view: '2d', p: 0, style: 'waterfall' });
    // Nothing is held at rest.
    expect(vc.hold(() => applied.push(2))).toBe(false);
  });

  it('reduced motion turning on mid-morph: the next T cuts and releases the held data', () => {
    let reduced = false;
    const clock = fakeClock();
    const vc = new ViewController(
      { send: () => undefined, emit: () => undefined, stage: () => STAGE, lanes: () => 4 },
      { clock, reducedMotion: () => reduced },
    );
    const applied: number[] = [];
    vc.toggle();
    clock.advance(100);
    vc.hold(() => applied.push(1));
    reduced = true;
    vc.toggle();
    clock.advance(1000 / 60);
    expect(applied).toEqual([1]);
    expect(vc.state().p).toBe(0);
  });

  it('a morph asked again while it runs keeps its clock: the close ends in 300 ms under load', () => {
    // The 3D Close that sometimes did not close (owner bug 2026-12-01): the host asked for the
    // morph out again on every re-render, after the frame's vsync time (a busy main thread), and
    // each ask restarted the clock, so the morph stalled or ran back. A frame's timestamp is its
    // vsync's, behind the wall clock a later task reads.
    let wall = 0;
    let vsync = 0;
    const pending: ((t: number) => void)[] = [];
    const clock: ViewClock = {
      now: () => wall,
      frame(cb) {
        pending.push(cb);
        return pending.length;
      },
      cancel() {
        // Never cancelled here.
      },
    };
    const vc = new ViewController(
      { send: () => undefined, emit: () => undefined, stage: () => STAGE, lanes: () => 4 },
      { clock, reducedMotion: () => false },
    );
    const frame = (): void => {
      vsync += 1000 / 60;
      wall = vsync;
      for (const cb of pending.splice(0)) cb(vsync);
    };
    vc.set('3d', 'cut');
    frame();
    expect(vc.state()).toMatchObject({ view: '3d', p: 1 });
    vc.set('2d', 'morph');
    // 400 ms of frames, each followed by a late re-render that asks for 2D again.
    for (let k = 0; k < 24; k++) {
      frame();
      wall = vsync + 20;
      vc.set('2d', 'morph');
    }
    expect(vc.state()).toMatchObject({ view: '2d', p: 0 });
  });
});

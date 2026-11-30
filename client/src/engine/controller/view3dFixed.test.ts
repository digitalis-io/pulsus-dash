/**
 * unit:waterfall-fixed-camera (owner decision 2026-11-30; T27 §4.3): the Waterfall look's camera
 * is fixed to the oblique pose. Drag (orbit and pan), the wheel (and a pinch, which arrives as a
 * wheel) and the reset change nothing there; the Perspective look keeps orbit, pan, dolly and
 * reset.
 */
import { describe, expect, it } from 'vitest';
import { ViewController, type ViewClock, type ViewRecord } from './view';

const STAGE = {
  css: { w: 1000, h: 600 },
  plot: { x: 60, y: 10, width: 920, height: 560 },
};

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

/** A controller in 3D at rest in `look`, its records and its pose at rest. */
function in3d(look: 'waterfall' | 'perspective') {
  const c = clock();
  const sent: ViewRecord[] = [];
  const vc = new ViewController(
    { send: (r) => sent.push(r), emit: () => undefined, stage: () => STAGE, lanes: () => 12 },
    { clock: c, reducedMotion: () => false },
  );
  vc.setStyle(look);
  vc.toggle();
  c.advance(500);
  const home = sent.at(-1)?.pose;
  if (home === undefined) throw new Error('no pose');
  return { c, sent, vc, home };
}

describe('unit:waterfall-fixed-camera', () => {
  it('drag, pan, wheel, pinch and reset leave the waterfall camera unchanged', () => {
    const { c, sent, vc, home } = in3d('waterfall');
    expect(home.projection.kind).toBe('oblique');
    expect(vc.cameraFixed()).toBe(true);
    const n = sent.length;
    vc.orbit(150, -60);
    vc.pan(40, 25);
    vc.wheel(500, 300, -300);
    vc.wheel(500, 300, 120);
    vc.reset();
    c.advance(50);
    expect(sent.length).toBe(n);
    expect(sent.at(-1)?.pose).toEqual(home);
  });

  it('the perspective look keeps orbit, pan, dolly and reset', () => {
    const { c, sent, vc, home } = in3d('perspective');
    expect(vc.cameraFixed()).toBe(false);
    for (const move of [
      () => {
        vc.orbit(150, -60);
      },
      () => {
        vc.pan(40, 25);
      },
      () => {
        vc.wheel(500, 300, -300);
      },
    ]) {
      vc.reset();
      c.advance(20);
      expect(sent.at(-1)?.pose).toEqual(home);
      move();
      c.advance(20);
      expect(sent.at(-1)?.pose).not.toEqual(home);
    }
    vc.reset();
    c.advance(20);
    expect(sent.at(-1)?.pose).toEqual(home);
  });

  it('switching to the waterfall puts the camera back on the oblique pose and fixes it', () => {
    const { c, sent, vc } = in3d('perspective');
    vc.orbit(150, -60);
    c.advance(20);
    vc.setStyle('waterfall');
    c.advance(20);
    const fixed = sent.at(-1)?.pose;
    expect(fixed?.projection.kind).toBe('oblique');
    vc.orbit(-90, 40);
    c.advance(20);
    expect(sent.at(-1)?.pose).toEqual(fixed);
  });
});

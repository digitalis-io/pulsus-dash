import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { endGlide, FOLLOW_TAU_MS, glideTo, placeAt } from './glide';

const at = (el: HTMLElement): number[] => el.style.translate.split(' ').map((s) => parseFloat(s));

describe('unit:glide', () => {
  let frames: FrameRequestCallback[] = [];
  let now = 1_000;
  const frame = (ms = 1000 / 60): void => {
    now += ms;
    for (const f of frames.splice(0)) f(now);
  };
  beforeEach(() => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f));
    vi.stubGlobal('cancelAnimationFrame', () => {
      frames = [];
    });
    document.documentElement.dataset['motion'] = 'full';
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete document.documentElement.dataset['motion'];
  });

  it('follows a steady pointer at a steady speed, whenever its events come', () => {
    const el = document.createElement('div');
    placeAt(el, 0, 0);
    const xs: number[] = [];
    // 4 px a frame, reported in uneven bursts: every third frame carries three moves' worth.
    for (let k = 1; k <= 90; k++) {
      if (k % 3 === 0) glideTo(el, 4 * k, 0);
      frame();
      xs.push(at(el)[0] ?? NaN);
    }
    const steps = xs.slice(31).map((x, i) => x - (xs[i + 30] ?? NaN));
    // It never stops or turns back, and no step is far from the pointer's own.
    expect(Math.min(...steps)).toBeGreaterThan(2);
    expect(Math.max(...steps)).toBeLessThan(6.5);
  });

  it('what follows the pointer itself is in place three frames after it rests', () => {
    const el = document.createElement('div');
    placeAt(el, 0, 0);
    glideTo(el, 200, 0, FOLLOW_TAU_MS);
    for (let k = 0; k < 3; k++) frame();
    expect(at(el)[0]).toBeGreaterThan(190);
  });

  it('lands on the whole pixel and asks for no more frames', () => {
    const el = document.createElement('div');
    placeAt(el, 0, 0);
    glideTo(el, 100.4, 50.6);
    for (let k = 0; k < 60; k++) frame();
    expect(at(el)).toEqual([100, 51]);
    expect(frames).toHaveLength(0);
  });

  it('is a cut for an element never placed, after its end, and under reduced motion', () => {
    const el = document.createElement('div');
    glideTo(el, 30, 40);
    expect(at(el)).toEqual([30, 40]);
    endGlide(el);
    glideTo(el, 90, 90);
    expect(at(el)).toEqual([90, 90]);
    document.documentElement.dataset['motion'] = 'reduced';
    glideTo(el, 10, 10);
    expect(at(el)).toEqual([10, 10]);
    expect(frames).toHaveLength(0);
  });
});

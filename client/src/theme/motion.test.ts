// `unit:motion-pref` (VL-016 as amended, T08-011): the Motion preference and its resolver.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MOTION_KEY,
  applyMotion,
  installMotion,
  motionPref,
  readMotionPref,
  reducedMotion,
  resolveMotion,
  setMotionPref,
  subscribeMotion,
  writeMotionPref,
} from './motion';

function storageWith(v: string | null): Storage {
  return { getItem: (k: string) => (k === MOTION_KEY ? v : null) } as unknown as Storage;
}
const throwing = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
} as unknown as Storage;

/** A system that reduces motion (`reduce`) or not. */
const system =
  (reduce: boolean) =>
  (q: string): boolean =>
    q === '(prefers-reduced-motion: reduce)' && reduce;

afterEach(() => {
  setMotionPref('system');
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('unit:motion-pref', () => {
  it('keeps the preference under pulsus-dash.motion, beside the theme', () => {
    expect(MOTION_KEY).toBe('pulsus-dash.motion');
  });

  it('defaults to follow system for missing, invalid and blocked storage', () => {
    expect(readMotionPref(storageWith(null))).toBe('system');
    expect(readMotionPref(storageWith('fast'))).toBe('system');
    expect(readMotionPref(throwing)).toBe('system');
    expect(readMotionPref(null)).toBe('system');
    expect(readMotionPref(storageWith('full'))).toBe('full');
    expect(readMotionPref(storageWith('reduced'))).toBe('reduced');
  });

  it('writes the preference and survives a blocked storage', () => {
    writeMotionPref(localStorage, 'reduced');
    expect(localStorage.getItem(MOTION_KEY)).toBe('reduced');
    expect(() => {
      writeMotionPref(throwing, 'full');
    }).not.toThrow();
  });

  it('resolves: the preference wins, follow system takes the system setting', () => {
    expect(resolveMotion('system', true)).toBe('reduced');
    expect(resolveMotion('system', false)).toBe('full');
    expect(resolveMotion('full', true)).toBe('full');
    expect(resolveMotion('full', false)).toBe('full');
    expect(resolveMotion('reduced', false)).toBe('reduced');
    expect(resolveMotion('reduced', true)).toBe('reduced');
  });

  it('applies the resolved motion to the root element', () => {
    const root = document.createElement('html');
    applyMotion('reduced', root);
    expect(root.getAttribute('data-motion')).toBe('reduced');
    applyMotion('full', root);
    expect(root.getAttribute('data-motion')).toBe('full');
  });

  it('reducedMotion combines the system setting with the preference, read live', () => {
    expect(reducedMotion(system(true))).toBe(true);
    expect(reducedMotion(system(false))).toBe(false);
    setMotionPref('full');
    expect(reducedMotion(system(true))).toBe(false);
    setMotionPref('reduced');
    expect(reducedMotion(system(false))).toBe(true);
  });

  it('setMotionPref stores it, sets data-motion at once and tells subscribers', () => {
    const seen: string[] = [];
    const off = subscribeMotion(() => seen.push(motionPref()));
    setMotionPref('reduced');
    expect(localStorage.getItem(MOTION_KEY)).toBe('reduced');
    expect(document.documentElement.getAttribute('data-motion')).toBe('reduced');
    setMotionPref('full');
    expect(document.documentElement.getAttribute('data-motion')).toBe('full');
    off();
    setMotionPref('system');
    expect(seen).toEqual(['reduced', 'full']);
  });

  it('installMotion follows a system change while the preference follows the system', () => {
    let reduce = false;
    let onChange: (() => void) | null = null;
    vi.stubGlobal('matchMedia', (q: string) => ({
      get matches() {
        return q === '(prefers-reduced-motion: reduce)' && reduce;
      },
      media: q,
      addEventListener: (_: string, cb: () => void) => {
        onChange = cb;
      },
      removeEventListener: () => {
        onChange = null;
      },
    }));
    const root = document.createElement('html');
    const off = installMotion(root);
    expect(root.getAttribute('data-motion')).toBe('full');
    reduce = true;
    (onChange as (() => void) | null)?.();
    expect(root.getAttribute('data-motion')).toBe('reduced');
    setMotionPref('full');
    (onChange as (() => void) | null)?.();
    expect(root.getAttribute('data-motion')).toBe('full');
    off();
    expect(onChange).toBeNull();
  });
});

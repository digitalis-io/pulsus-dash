// `unit:patterns-pref` (T21-003 as amended 2026-11-30): the "Patterns on charts" preference, off
// by default, and forced colours / high contrast turning patterns on whatever it says.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PATTERNS_KEY,
  applyPatterns,
  chartPatterns,
  installPatterns,
  patternsPref,
  readPatternsPref,
  resolvePatterns,
  setPatternsPref,
  subscribePatterns,
  systemForcesPatterns,
  writePatternsPref,
} from './chartPatterns';

function storageWith(v: string | null): Storage {
  return { getItem: (k: string) => (k === PATTERNS_KEY ? v : null) } as unknown as Storage;
}
const throwing = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
} as unknown as Storage;

const none = (): boolean => false;
const forced = (q: string): boolean => q === '(forced-colors: active)';
const contrast = (q: string): boolean => q === '(prefers-contrast: more)';

afterEach(() => {
  setPatternsPref('off');
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('unit:patterns-pref', () => {
  it('keeps the preference under pulsus-dash.patterns, beside the theme and motion', () => {
    expect(PATTERNS_KEY).toBe('pulsus-dash.patterns');
  });

  it('defaults to off for missing, invalid and blocked storage', () => {
    expect(readPatternsPref(storageWith(null))).toBe('off');
    expect(readPatternsPref(storageWith('yes'))).toBe('off');
    expect(readPatternsPref(throwing)).toBe('off');
    expect(readPatternsPref(null)).toBe('off');
    expect(readPatternsPref(storageWith('on'))).toBe('on');
  });

  it('writes the preference and survives a blocked storage', () => {
    writePatternsPref(localStorage, 'on');
    expect(localStorage.getItem(PATTERNS_KEY)).toBe('on');
    expect(() => {
      writePatternsPref(throwing, 'on');
    }).not.toThrow();
  });

  it('charts are clean by default: patterns off', () => {
    expect(patternsPref()).toBe('off');
    expect(chartPatterns(none)).toBe(false);
  });

  it('the preference turns patterns on', () => {
    setPatternsPref('on');
    expect(chartPatterns(none)).toBe(true);
    expect(localStorage.getItem(PATTERNS_KEY)).toBe('on');
  });

  it('forced colours and high contrast turn patterns on whatever the preference', () => {
    expect(resolvePatterns('off', true)).toBe(true);
    expect(resolvePatterns('off', false)).toBe(false);
    expect(resolvePatterns('on', false)).toBe(true);
    expect(systemForcesPatterns(forced)).toBe(true);
    expect(systemForcesPatterns(contrast)).toBe(true);
    expect(systemForcesPatterns(none)).toBe(false);
    expect(chartPatterns(forced)).toBe(true);
    expect(chartPatterns(contrast)).toBe(true);
  });

  it('tells the subscribers on a change, not on the same value', () => {
    const cb = vi.fn();
    const off = subscribePatterns(cb);
    setPatternsPref('on');
    setPatternsPref('on');
    expect(cb).toHaveBeenCalledTimes(1);
    off();
    setPatternsPref('off');
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('sets data-patterns on the root and keeps it current', () => {
    const root = document.createElement('div');
    applyPatterns(true, root);
    expect(root.dataset['patterns']).toBe('on');
    const uninstall = installPatterns(root);
    expect(root.dataset['patterns']).toBe('off');
    setPatternsPref('on');
    expect(root.dataset['patterns']).toBe('on');
    uninstall();
    setPatternsPref('off');
    expect(root.dataset['patterns']).toBe('on');
  });

  it('a forced-colours change sets the root on and tells the subscribers', () => {
    let matches = false;
    const handlers = new Set<() => void>();
    vi.stubGlobal('matchMedia', (q: string) => ({
      get matches() {
        return q === '(forced-colors: active)' && matches;
      },
      addEventListener: (_: string, h: () => void) => handlers.add(h),
      removeEventListener: (_: string, h: () => void) => handlers.delete(h),
    }));
    const root = document.createElement('div');
    const cb = vi.fn();
    const off = subscribePatterns(cb);
    const uninstall = installPatterns(root);
    expect(root.dataset['patterns']).toBe('off');
    matches = true;
    for (const h of handlers) h();
    expect(root.dataset['patterns']).toBe('on');
    expect(cb).toHaveBeenCalled();
    expect(chartPatterns()).toBe(true);
    uninstall();
    off();
    expect(handlers.size).toBe(0);
  });
});

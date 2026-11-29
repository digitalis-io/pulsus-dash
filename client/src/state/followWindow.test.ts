/** The refresh follow's rule (`followWindow.ts`): which window changes glide as a refresh. */
import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useFollowing, windowMotion } from './followWindow';

const H = 3_600_000;
const W = { fromMs: 10 * H, toMs: 11 * H };
const by = (ms: number) => ({ fromMs: W.fromMs + ms, toMs: W.toMs + ms });

describe('windowMotion', () => {
  it('a refresh follows', () => {
    // The anchor moved: both ends forward by the interval, the width kept.
    expect(windowMotion(W, by(10_000))).toBe('follow');
    expect(windowMotion(W, by(H))).toBe('follow');
  });

  it('anything else morphs', () => {
    expect(windowMotion(null, W)).toBe('morph');
    expect(windowMotion(W, W)).toBe('morph');
    // Backwards, a new width, or further than one width.
    expect(windowMotion(W, by(-10_000))).toBe('morph');
    expect(windowMotion(W, { fromMs: W.fromMs, toMs: W.toMs + 10_000 })).toBe('morph');
    expect(windowMotion(W, by(H + 1))).toBe('morph');
  });
});

describe('useFollowing', () => {
  it('the last change was a follow', () => {
    const { result, rerender } = renderHook(({ w }) => useFollowing(w), {
      initialProps: { w: W },
    });
    expect(result.current).toBe(false);
    rerender({ w: by(10_000) });
    expect(result.current).toBe(true);
    // An equal window (a new object) keeps it.
    rerender({ w: by(10_000) });
    expect(result.current).toBe(true);
    rerender({ w: { fromMs: W.fromMs - H, toMs: W.toMs } });
    expect(result.current).toBe(false);
  });
});

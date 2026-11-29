/** The refresh follow's rule (`followWindow.ts`): which window changes glide as a refresh. */
import { describe, expect, it } from 'vitest';
import { windowMotion, type ResolvedWindow } from './followWindow';

const H = 3_600_000;
const W: ResolvedWindow = { from: 'now-1h', to: 'now', fromMs: 10 * H, toMs: 11 * H };
const by = (ms: number, o: Partial<ResolvedWindow> = {}): ResolvedWindow => ({
  ...W,
  fromMs: W.fromMs + ms,
  toMs: W.toMs + ms,
  ...o,
});

describe('windowMotion', () => {
  it('a refresh follows', () => {
    // The anchor moved under the same expressions: both ends forward, the width kept.
    expect(windowMotion(W, by(10_000))).toBe('follow');
    expect(windowMotion(W, by(H))).toBe('follow');
  });

  it('anything else morphs', () => {
    expect(windowMotion(null, W)).toBe('morph');
    expect(windowMotion(W, W)).toBe('morph');
    // Backwards, a new width, further than one width.
    expect(windowMotion(W, by(-10_000))).toBe('morph');
    expect(windowMotion(W, { ...W, toMs: W.toMs + 10_000 })).toBe('morph');
    expect(windowMotion(W, by(H + 1))).toBe('morph');
    // The same move by a new range (a step forward, a commit): the expressions changed.
    const abs = (ms: number) => new Date(ms).toISOString();
    expect(windowMotion(W, by(H, { from: abs(W.fromMs + H), to: abs(W.toMs + H) }))).toBe('morph');
  });
});

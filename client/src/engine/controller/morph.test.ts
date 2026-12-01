/** The range morph's pure parts (`morph.ts`): the easing, the span and value interpolation, the reveal's phases. */
import { describe, expect, it } from 'vitest';
import { motion } from '../../styles/tokens';
import {
  bezier,
  FOLLOW,
  FOLLOW_MS,
  lerpRange,
  lerpSpan,
  MORPH_MS,
  REVEAL_FADE_MS,
  REVEAL_MS,
  revealAt,
  sameKeys,
  smooth,
  SpanTween,
} from './morph';

describe('range morph easing', () => {
  it('easing smooth', () => {
    expect(smooth(0)).toBe(0);
    expect(smooth(1)).toBe(1);
    let prev = 0;
    for (let k = 1; k <= 20; k++) {
      const y = smooth(k / 20);
      expect(y).toBeGreaterThanOrEqual(prev);
      prev = y;
    }
    // Parity with the engine's `reveal::smooth` (dash-scene, `smooth_parity`).
    expect(smooth(0.5)).toBeCloseTo(0.762_251, 5);
    expect(bezier('cubic-bezier(0, 0, 1, 1)')(0.3)).toBeCloseTo(0.3, 6);
  });
});

describe('range morph interpolation', () => {
  const a = { lo: 0, hi: 100 };
  const b = { lo: 1_000, hi: 1_400 };

  it('span interpolation', () => {
    expect(lerpSpan(a, b, 0)).toBe(a);
    expect(lerpSpan(a, b, 1)).toBe(b);
    const m = lerpSpan(a, b, 0.5);
    // The centre is linear, the width geometric.
    expect((m.lo + m.hi) / 2).toBeCloseTo(625, 9);
    expect(m.hi - m.lo).toBeCloseTo(200, 9);
    const r = lerpRange({ min: 0, max: 10 }, { min: 10, max: 30 }, 0.25);
    expect(r).toEqual({ min: 2.5, max: 15 });
  });

  it('span tween', () => {
    expect(SpanTween.of(a, { ...a })).toBeNull();
    const t = SpanTween.of(a, b);
    // The clock starts at the first frame.
    expect(t?.at(1_000).span).toEqual(a);
    const mid = t?.at(1_000 + MORPH_MS / 2);
    expect(mid?.done).toBe(false);
    expect(mid?.span.lo).toBeGreaterThan(a.lo);
    expect(mid?.span.hi).toBeLessThan(b.hi);
    expect(t?.at(1_000 + MORPH_MS)).toEqual({ span: b, done: true });
  });
});

describe('range morph reveal', () => {
  it('reveal phases', () => {
    expect(revealAt(0)).toEqual({ sweep: 0, prevAlpha: 1, done: false });
    expect(revealAt(REVEAL_MS / 2).sweep).toBeCloseTo(smooth(0.5), 9);
    expect(revealAt(REVEAL_MS + REVEAL_FADE_MS / 2)).toEqual({
      sweep: 1,
      prevAlpha: 0.5,
      done: false,
    });
    expect(revealAt(REVEAL_MS + REVEAL_FADE_MS).done).toBe(true);
    // A crossfade alone: no sweep.
    expect(revealAt(75, 0)).toEqual({ sweep: 1, prevAlpha: 0.5, done: false });
  });
});

describe('refresh follow timing', () => {
  it('follow tokens', () => {
    expect(FOLLOW_MS).toBe(motion['range-follow']);
    expect(FOLLOW.ms).toBe(FOLLOW_MS);
    expect(FOLLOW.ease(0.5)).toBeCloseTo(bezier(motion['easing-out'])(0.5), 9);
  });

  it('follow tween', () => {
    const a = { lo: 0, hi: 100 };
    const b = { lo: 10, hi: 110 };
    const t = SpanTween.of(a, b, FOLLOW);
    if (t === null) throw new Error('no tween');
    expect(t.at(1_000).span).toBe(a);
    const mid = t.at(1_000 + FOLLOW_MS / 2).span;
    // An ease-out: past the halfway point at half time; the width is kept on the way.
    expect(mid.lo).toBeGreaterThan(5);
    expect(mid.lo).toBeLessThan(10);
    expect(mid.hi - mid.lo).toBeCloseTo(100, 9);
    const end = t.at(1_000 + FOLLOW_MS);
    expect(end.done).toBe(true);
    expect(end.span).toBe(b);
  });
});

// sameKeys (#543, T27-015): a ranked set that changed crossfades on a follow.
describe('sameKeys crossfade', () => {
  const s = (key: string) => ({
    key,
    labels: {},
    timestamps: new Float64Array([0]),
    values: new Float64Array([1]),
  });
  it('the same keys in any order, or not', () => {
    expect(sameKeys([s('a'), s('b')], [s('b'), s('a')])).toBe(true);
    expect(sameKeys([s('a'), s('b')], [s('a'), s('c')])).toBe(false);
    expect(sameKeys([s('a'), s('b')], [s('a')])).toBe(false);
    expect(sameKeys([], [])).toBe(true);
  });
});

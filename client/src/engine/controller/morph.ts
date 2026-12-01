/**
 * The range morph (owner request, builds on #304): a line chart's camera glides from the time
 * range on screen to a new one over `motion.range-morph` (450 ms) on `motion.easing-smooth`, and
 * the auto value domain follows; new data is then revealed by a left-to-right sweep over
 * `motion.range-reveal` (350 ms), after which the data drawn before fades out over the crossfade's
 * 150 ms (ADR-0039). Pure: the clock is the caller's.
 *
 * The time span is interpolated about its centre with a geometric width, so a 7 d → 1 h change
 * zooms at a steady visual rate instead of rushing at the end. A retarget starts from the span on
 * screen at that instant: rapid changes never snap back.
 *
 * The refresh follow (`FOLLOW`): a window moved forward at the same width glides there over
 * `motion.range-follow` (350 ms) on `motion.easing-out`, once its data is in, with no reveal.
 */
import type { SeriesFrame, ValueRange } from '../api';
import { motion } from '../../styles/tokens';
import type { Span } from '../canvas2d/camera';

export const MORPH_MS: number = motion['range-morph'];
export const REVEAL_MS: number = motion['range-reveal'];
/** The data crossfade after a reveal (ADR-0039, T02-007). */
export const REVEAL_FADE_MS = 150;
/** A window change arms the reveal of the data that arrives for it within this long. */
export const REVEAL_ARM_MS = 4_000;
/** The refresh follow's glide (`motion.range-follow`, on `motion.easing-out`). */
export const FOLLOW_MS: number = motion['range-follow'];
/** A follow waits this long for its window's data before it glides anyway. */
export const FOLLOW_HOLD_MS = 3_000;

/** The four control values of a CSS `cubic-bezier(x1, y1, x2, y2)`. */
function parseBezier(text: string): readonly [number, number, number, number] {
  const m = /cubic-bezier\(\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([^)]+)\)/.exec(text);
  const n = m === null ? [] : m.slice(1).map(Number);
  const [a = 0.42, b = 0, c = 0.58, d = 1] = n.every(Number.isFinite) ? n : [];
  return [a, b, c, d];
}

/** A CSS cubic Bézier timing function: progress x ∈ [0, 1] → eased y (Newton, then bisection). */
export function bezier(text: string): (x: number) => number {
  const [x1, y1, x2, y2] = parseBezier(text);
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  const sx = (t: number): number => ((ax * t + bx) * t + cx) * t;
  const sy = (t: number): number => ((ay * t + by) * t + cy) * t;
  const dx = (t: number): number => (3 * ax * t + 2 * bx) * t + cx;
  return (x) => {
    if (!(x > 0)) return 0;
    if (x >= 1) return 1;
    let t = x;
    for (let k = 0; k < 8; k++) {
      const e = sx(t) - x;
      if (Math.abs(e) < 1e-7) return sy(t);
      const d = dx(t);
      if (Math.abs(d) < 1e-6) break;
      t -= e / d;
    }
    let lo = 0;
    let hi = 1;
    t = x;
    for (let k = 0; k < 40; k++) {
      const v = sx(t);
      if (Math.abs(v - x) < 1e-7) break;
      if (v < x) lo = t;
      else hi = t;
      t = (lo + hi) / 2;
    }
    return sy(t);
  };
}

/** `motion.easing-smooth`. */
export const smooth: (x: number) => number = bezier(motion['easing-smooth']);
/** `motion.easing-out`. */
export const easeOut: (x: number) => number = bezier(motion['easing-out']);

/** A tween's length and curve. */
export interface Timing {
  readonly ms: number;
  readonly ease: (x: number) => number;
}

/** The range morph: `motion.range-morph` on `easing-smooth`. */
export const MORPH: Timing = { ms: MORPH_MS, ease: smooth };
/** The refresh follow: `motion.range-follow` on `easing-out`. */
export const FOLLOW: Timing = { ms: FOLLOW_MS, ease: easeOut };

/** The span at eased progress `e`: the centre linear, the width geometric (both ends exact). */
export function lerpSpan(a: Span, b: Span, e: number): Span {
  if (e <= 0) return a;
  if (e >= 1) return b;
  const wa = a.hi - a.lo;
  const wb = b.hi - b.lo;
  const w = wa > 0 && wb > 0 ? wa * Math.pow(wb / wa, e) : wa + (wb - wa) * e;
  const c = (a.lo + a.hi) / 2 + ((b.lo + b.hi) / 2 - (a.lo + a.hi) / 2) * e;
  return { lo: c - w / 2, hi: c + w / 2 };
}

/** The value range at eased progress `e`, both ends linear. */
export function lerpRange(a: ValueRange, b: ValueRange, e: number): ValueRange {
  if (e <= 0) return a;
  if (e >= 1) return b;
  return { min: a.min + (b.min - a.min) * e, max: a.max + (b.max - a.max) * e };
}

/**
 * A tween of a time span: from the span on screen when it started to its target. Its clock starts
 * at its first frame (`at`), so a slow first frame (the render that changed the range) never eats
 * into the motion.
 */
export class SpanTween {
  private startMs = NaN;

  private constructor(
    readonly from: Span,
    readonly to: Span,
    private readonly timing: Timing,
  ) {}

  /** A tween from `from` to `to` (the morph's timing by default); null when they are equal. */
  static of(from: Span, to: Span, timing: Timing = MORPH): SpanTween | null {
    if (from.lo === to.lo && from.hi === to.hi) return null;
    return new SpanTween(from, to, timing);
  }

  /** The span at `now`, and whether the tween has ended; the first call starts the clock. */
  at(now: number): { readonly span: Span; readonly done: boolean } {
    if (Number.isNaN(this.startMs)) this.startMs = now;
    const x = (now - this.startMs) / this.timing.ms;
    if (!(x < 1)) return { span: this.to, done: true };
    return { span: lerpSpan(this.from, this.to, this.timing.ease(Math.max(0, x))), done: false };
  }
}

/**
 * A tween of the auto value domain: from the domain on screen when it started to the auto domain
 * of the frame's current inputs, read each frame (it moves as data arrives).
 */
export class RangeTween {
  private startMs = NaN;

  constructor(
    readonly from: ValueRange,
    private readonly timing: Timing = MORPH,
  ) {}

  /** The range at `now` toward `to`, and whether the tween has ended; the first call starts it. */
  at(now: number, to: ValueRange): { readonly range: ValueRange; readonly done: boolean } {
    if (Number.isNaN(this.startMs)) this.startMs = now;
    const x = (now - this.startMs) / this.timing.ms;
    if (!(x < 1)) return { range: to, done: true };
    return { range: lerpRange(this.from, to, this.timing.ease(Math.max(0, x))), done: false };
  }
}

/** Where a reveal is at `elapsed` ms: the sweep's fraction of the plot, then the fade's alpha. */
export interface RevealAt {
  /** 0..1 of the plot's width drawn of the new data; 1 once the sweep ended. */
  readonly sweep: number;
  /** The previous data's opacity: 1 during the sweep, then down to 0 over the fade. */
  readonly prevAlpha: number;
  readonly done: boolean;
}

/** A reveal (sweep, then crossfade) `elapsed` ms after it started; `sweepMs` 0: the fade alone. */
export function revealAt(elapsed: number, sweepMs: number = REVEAL_MS): RevealAt {
  const t = Math.max(0, elapsed);
  if (t < sweepMs) return { sweep: smooth(t / sweepMs), prevAlpha: 1, done: false };
  const f = (t - sweepMs) / REVEAL_FADE_MS;
  if (f >= 1) return { sweep: 1, prevAlpha: 0, done: true };
  return { sweep: 1, prevAlpha: 1 - f, done: false };
}

/** Same keys, timestamps and values (NaN equal to NaN): a refresh that changed nothing. */
export function sameSeries(a: readonly SeriesFrame[], b: readonly SeriesFrame[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  const same = (x: Float64Array, y: Float64Array): boolean => {
    if (x === y) return true;
    if (x.length !== y.length) return false;
    for (let k = 0; k < x.length; k++) {
      const p = x[k] ?? NaN;
      const q = y[k] ?? NaN;
      if (p !== q && !(Number.isNaN(p) && Number.isNaN(q))) return false;
    }
    return true;
  };
  return a.every((s, k) => {
    const t = b[k];
    return (
      t !== undefined &&
      s.key === t.key &&
      same(s.timestamps, t.timestamps) &&
      same(s.values, t.values)
    );
  });
}

/**
 * The same series keys, in any order (#543, T27-015): a refresh whose ranked set changed (another
 * top k) crossfades on its follow instead of gliding a set that cuts.
 */
export function sameKeys(a: readonly SeriesFrame[], b: readonly SeriesFrame[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  const keys = new Set(a.map((s) => s.key));
  return b.every((s) => keys.has(s.key));
}

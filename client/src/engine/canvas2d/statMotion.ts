/**
 * A stat tile's refresh motion (the refresh follow, after #398): when a refresh's answer is in, the
 * number counts from the one on screen to the new value and the sparkline's value range eases to
 * the new one (never narrower than the new points', so none is eased off the tile), over
 * `motion.range-follow` on `motion.easing-out` (`FOLLOW`), while the controller
 * glides the window. A tween made while the user rests the pointer on the tile is held (`from` is
 * drawn) until the controller lets the follow go (`start`). Its clock starts at its first drawn
 * frame. Pure, the caller's clock.
 */
import type { ValueRange } from '../api';
import { FOLLOW, lerpRange, type Timing } from '../controller/morph';

/** What a stat tile draws: its number and its sparkline's value range (null: no sparkline). */
export interface StatShown {
  readonly value: number;
  readonly spark: ValueRange | null;
}

/**
 * The number at eased progress `e`: from `a` to `b`, whole when both ends are (a count); `b` when
 * either end is not finite (nothing to count from).
 */
export function lerpStat(a: number, b: number, e: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return b;
  if (e >= 1) return b;
  const v = a + (b - a) * Math.max(0, e);
  return Number.isInteger(a) && Number.isInteger(b) ? Math.round(v) : v;
}

/** The smallest range holding both: the new points are never eased off the tile. */
const hull = (a: ValueRange, b: ValueRange): ValueRange => ({
  min: Math.min(a.min, b.min),
  max: Math.max(a.max, b.max),
});

const sameSpark = (a: ValueRange | null, b: ValueRange | null): boolean =>
  a === null || b === null ? a === b : a.min === b.min && a.max === b.max;

export class StatTween {
  private startMs = NaN;
  private running = false;

  private constructor(
    readonly from: StatShown,
    readonly to: StatShown,
    private readonly timing: Timing,
  ) {}

  /** A tween from what is on screen to `to`; null when there is nothing to count or ease. */
  static of(from: StatShown, to: StatShown, timing: Timing = FOLLOW): StatTween | null {
    const count = Number.isFinite(from.value) && Number.isFinite(to.value);
    if (!count && sameSpark(from.spark, to.spark)) return null;
    if (from.value === to.value && sameSpark(from.spark, to.spark)) return null;
    return new StatTween(count ? from : { value: to.value, spark: from.spark }, to, timing);
  }

  /** The follow was let go: the tween runs from its next frame. */
  start(): void {
    this.running = true;
  }

  get started(): boolean {
    return this.running;
  }

  /** What to draw at `now`, and whether the tween has ended; held: `from`. */
  at(now: number): { readonly shown: StatShown; readonly done: boolean } {
    if (!this.running) return { shown: this.from, done: false };
    if (Number.isNaN(this.startMs)) this.startMs = now;
    const x = (now - this.startMs) / this.timing.ms;
    if (!(x < 1)) return { shown: this.to, done: true };
    const e = this.timing.ease(Math.max(0, x));
    const f = this.from.spark;
    const t = this.to.spark;
    return {
      shown: {
        value: lerpStat(this.from.value, this.to.value, e),
        spark: f !== null && t !== null ? hull(lerpRange(f, t, e), t) : t,
      },
      done: false,
    };
  }
}

/**
 * `bench:log-scroll`'s sweep (#380, T26-069): the pure parts. A **stall** is a frame during input
 * in which the list could move but does not. The bench samples once per animation frame, in the
 * page, what any build of the list shows (so the check also runs on a build with slices, the D13
 * proof): the input since the previous sample, the top row and whether either end is in view.
 */

/** One animation frame of the sweep's in-page recorder. */
export interface SweepSample {
  /** `performance.now()` at the sample (the frame's rAF time). */
  readonly t: number;
  /** The `deltaY` sum of the wheel events since the previous sample (0: none). */
  readonly wheel: number;
  /** The pointer's latest `clientY`. */
  readonly y: number;
  /** The top fully visible row's ordinal and offset as a token; null when no row is shown. */
  readonly top: string | null;
  /** The list can move down (the last held row is not in view) and up (nor the first). */
  readonly canDown: boolean;
  readonly canUp: boolean;
}

/** A thumb drag: the pointer `clientY` range in which a move changes the thumb's fraction. */
export interface DragRange {
  readonly lo: number;
  readonly hi: number;
}

/** Nearest-rank percentile `p` (0–100) of `xs`; 0 when empty. */
export function percentile(xs: readonly number[], p: number): number {
  void xs;
  void p;
  return 0;
}

export interface Quantiles {
  readonly samples: number;
  readonly p50Ms: number;
  readonly p90Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
}

/** The quantiles of `xs` (ms). */
export function quantiles(xs: readonly number[]): Quantiles {
  void xs;
  return { samples: 0, p50Ms: 0, p90Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
}

/** The direction input asked for between two samples: the wheel's sign, else (in a drag) the
 *  sign of the pointer's move within `drag`; 0 when there was none. */
export function inputDir(prev: SweepSample, cur: SweepSample, drag?: DragRange): -1 | 0 | 1 {
  void prev;
  void cur;
  void drag;
  return 0;
}

/** The stalls of `s`: a sample k whose input (since k − 1) asked to move the way the list could
 *  move at k − 1, while the top row at k + 1 is still the one at k − 1. Input applied in the same
 *  frame or the next one counts as a move, whichever order the frame's callbacks ran in; the first
 *  and last samples are not judged. */
export function stalls(s: readonly SweepSample[], drag?: DragRange): number {
  void s;
  void drag;
  return -1;
}

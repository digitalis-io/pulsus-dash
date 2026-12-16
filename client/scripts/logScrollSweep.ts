/**
 * `bench:log-scroll`'s sweep (#380, T26-069): the pure parts. A **stall** is a frame during input
 * in which the list could move but does not. The bench samples once per animation frame, in the
 * page, what any build of the list shows (so the check also runs on a build with slices, the D13
 * proof): the input since the previous sample, and after the frame's callbacks the top row and
 * whether either end is in view.
 */

/** One animation frame of the sweep's in-page recorder. */
export interface SweepSample {
  /** The recording's frame number, from 0, one a frame. */
  readonly frame: number;
  /** The frame's position was delivered (false: the probe's observer did not run for it). */
  readonly observed: boolean;
  /** `performance.now()` at the sample (the frame's rAF time). */
  readonly t: number;
  /** The `deltaY` sum of the wheel events since the previous sample (0: none). */
  readonly wheel: number;
  /** The pointer's latest `clientY`. */
  readonly y: number;
  /** The `pointermove` events since the previous sample. */
  readonly pointer: number;
  /** The top fully visible row's ordinal and offset as a token, after the frame's rAF callbacks
   *  (so after the list applied this sample's input); null when no row is shown. */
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
  const s = [...xs].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[i] ?? 0;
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
  return {
    samples: xs.length,
    p50Ms: percentile(xs, 50),
    p90Ms: percentile(xs, 90),
    p95Ms: percentile(xs, 95),
    p99Ms: percentile(xs, 99),
    maxMs: xs.reduce((m, x) => Math.max(m, x), 0),
  };
}

const clamp = (y: number, r: DragRange): number => Math.min(r.hi, Math.max(r.lo, y));

/** The direction input asked for between two samples: the wheel's sign, else (in a drag) the
 *  sign of the pointer's move within `drag`; 0 when there was none. */
export function inputDir(prev: SweepSample, cur: SweepSample, drag?: DragRange): -1 | 0 | 1 {
  if (cur.wheel !== 0) return cur.wheel > 0 ? 1 : -1;
  if (drag === undefined) return 0;
  const d = clamp(cur.y, drag) - clamp(prev.y, drag);
  return d > 0 ? 1 : d < 0 ? -1 : 0;
}

/** The samples after the first whose input asked for a move (so a recorder that saw no input is
 *  not read as 0 stalls). */
export function inputFrames(s: readonly SweepSample[], drag?: DragRange): number {
  let n = 0;
  for (let k = 1; k < s.length; k += 1) {
    const a = s[k - 1];
    const b = s[k];
    if (a !== undefined && b !== undefined && inputDir(a, b, drag) !== 0) n += 1;
  }
  return n;
}

/** The stalls of `s`, each sample's input and position taken in the same frame (the position after
 *  the frame's rAF callbacks and layout, so after the list applied the input): a sample k whose
 *  input (since k − 1) asked to move the way the list could move at k − 1, while its top row is
 *  still the one at k − 1. The first sample is the pre-input baseline; every input frame is
 *  judged, the first one too. */
export function stalls(s: readonly SweepSample[], drag?: DragRange): number {
  let n = 0;
  for (let k = 1; k < s.length; k += 1) {
    const a = s[k - 1];
    const b = s[k];
    if (a === undefined || b === undefined) continue;
    const d = inputDir(a, b, drag);
    if (d === 0 || !(d > 0 ? a.canDown : a.canUp) || a.top === null) continue;
    if (b.top === a.top) n += 1;
  }
  return n;
}

/** Frames of a recording that cannot be judged. */
export interface SampleGaps {
  readonly noBaseline: boolean;
  readonly missing: number;
  readonly nullTops: number;
}

/** What a recording lacks for `stalls` to judge it: `noBaseline`, sample 0 is not a pre-input
 *  baseline (not delivered, no row shown, or input in it; an empty recording too); `missing`, frames whose position was not
 *  delivered or whose frame number was skipped (an empty recording has no baseline: 1);
 *  `nullTops`, input frames whose position, or whose baseline (the frame before), shows no row. */
export function sampleGaps(s: readonly SweepSample[], drag?: DragRange): SampleGaps {
  if (s.length === 0) return { noBaseline: true, missing: 1, nullTops: 0 };
  let missing = 0;
  let nullTops = 0;
  const f0 = s[0]?.frame ?? 0;
  for (let k = 0; k < s.length; k += 1) {
    const b = s[k];
    if (b === undefined) continue;
    if (!b.observed) missing += 1;
    else if (b.frame !== f0 + k) missing += 1;
    const a = s[k - 1];
    if (a === undefined || inputDir(a, b, drag) === 0) continue;
    if (a.top === null || b.top === null) nullTops += 1;
  }
  const b0 = s[0];
  const noBaseline =
    b0 === undefined || !b0.observed || b0.top === null || b0.wheel !== 0 || b0.pointer > 0;
  return { noBaseline, missing, nullTops };
}

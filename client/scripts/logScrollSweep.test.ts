import { describe, expect, it } from 'vitest';
import {
  inputDir,
  inputFrames,
  percentile,
  quantiles,
  sampleGaps,
  stalls,
  type SweepSample,
} from './logScrollSweep.ts';

/** A sample at frame `i`: `wheel` px, pointer `y`, top row token `top`; both ends out of view. */
const at = (
  i: number,
  top: string | null,
  o: {
    wheel?: number;
    y?: number;
    pointer?: number;
    canDown?: boolean;
    canUp?: boolean;
    observed?: boolean;
  } = {},
): SweepSample => ({
  frame: i,
  observed: o.observed ?? true,
  t: i * 16.7,
  wheel: o.wheel ?? 0,
  y: o.y ?? 0,
  pointer: o.pointer ?? 0,
  top,
  canDown: o.canDown ?? true,
  canUp: o.canUp ?? true,
});

describe('percentile and quantiles', () => {
  it('takes the nearest rank', () => {
    const xs = [5, 1, 4, 2, 3, 6, 7, 8, 9, 10];
    expect(percentile(xs, 50)).toBe(5);
    expect(percentile(xs, 90)).toBe(9);
    expect(percentile(xs, 99)).toBe(10);
    expect(percentile([], 50)).toBe(0);
  });

  it('reports every quantile and the maximum', () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(quantiles(xs)).toEqual({
      samples: 100,
      p50Ms: 50,
      p90Ms: 90,
      p95Ms: 95,
      p99Ms: 99,
      maxMs: 100,
    });
    expect(quantiles([])).toEqual({
      samples: 0,
      p50Ms: 0,
      p90Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
    });
  });
});

describe('inputDir', () => {
  it('reads the wheel, else the pointer inside the drag range', () => {
    expect(inputDir(at(0, 'a'), at(1, 'a', { wheel: 40 }))).toBe(1);
    expect(inputDir(at(0, 'a'), at(1, 'a', { wheel: -3 }))).toBe(-1);
    expect(inputDir(at(0, 'a', { y: 10 }), at(1, 'a', { y: 20 }))).toBe(0);
    const drag = { lo: 100, hi: 400 };
    expect(inputDir(at(0, 'a', { y: 150 }), at(1, 'a', { y: 160 }), drag)).toBe(1);
    expect(inputDir(at(0, 'a', { y: 160 }), at(1, 'a', { y: 150 }), drag)).toBe(-1);
    // Past either end of the range the thumb cannot move.
    expect(inputDir(at(0, 'a', { y: 400 }), at(1, 'a', { y: 420 }), drag)).toBe(0);
    expect(inputDir(at(0, 'a', { y: 90 }), at(1, 'a', { y: 100 }), drag)).toBe(0);
    expect(inputDir(at(0, 'a', { y: 390 }), at(1, 'a', { y: 420 }), drag)).toBe(1);
  });
});

describe('stalls', () => {
  it('counts no stall when each input moves the list in its frame', () => {
    const same = [at(0, 'a'), at(1, 'b', { wheel: 30 }), at(2, 'c', { wheel: 30 }), at(3, 'd')];
    expect(stalls(same)).toBe(0);
  });

  it('judges the first input frame against the pre-input baseline, with no latency allowed', () => {
    // A stationary first input frame, then movement: one stall.
    const first = [at(0, 'a'), at(1, 'a', { wheel: 30 }), at(2, 'b', { wheel: 30 }), at(3, 'c')];
    expect(stalls(first)).toBe(1);
    expect(stalls([at(0, 'a'), at(1, 'a', { wheel: 30 })])).toBe(1);
    // A later input frame that does not move is a stall, though the next one moves.
    const lag = [
      at(0, 'a'),
      at(1, 'b', { wheel: 30 }),
      at(2, 'b', { wheel: 30 }),
      at(3, 'c', { wheel: 30 }),
    ];
    expect(stalls(lag)).toBe(1);
  });

  it('counts every other frame of input when the list moves on alternate frames', () => {
    // Input every frame; positions A, B, B, C, C, D: a two-frame window would see a move each time.
    const w = { wheel: 30 };
    const alternate = [
      at(0, 'A', w),
      at(1, 'B', w),
      at(2, 'B', w),
      at(3, 'C', w),
      at(4, 'C', w),
      at(5, 'D', w),
    ];
    expect(stalls(alternate)).toBe(2);
    // Positions A, A, B, B, C: both stationary input frames.
    const aabbc = [at(0, 'A'), at(1, 'A', w), at(2, 'B', w), at(3, 'B', w), at(4, 'C', w)];
    expect(stalls(aabbc)).toBe(2);
    // The same in a drag, a pointer move every frame.
    const drag = { lo: 0, hi: 1_000 };
    const ys = ['A', 'A', 'B', 'B', 'C', 'C'].map((top, i) => at(i, top, { y: 10 * i }));
    expect(stalls(ys, drag)).toBe(3);
  });

  it('counts each frame of input over which the top row stays put', () => {
    // A slice end: wheel input for four frames, the list does not move.
    const s = [
      at(0, 'a'),
      at(1, 'b', { wheel: 30 }),
      at(2, 'end', { wheel: 30 }),
      at(3, 'end', { wheel: 30 }),
      at(4, 'end', { wheel: 30 }),
      at(5, 'end', { wheel: 30 }),
      at(6, 'end'),
    ];
    expect(stalls(s)).toBe(3);
  });

  it('counts no stall without input, at the end input asks for, or before any row is shown', () => {
    expect(stalls([at(0, 'a'), at(1, 'a'), at(2, 'a'), at(3, 'a')])).toBe(0);
    const atEnd = { wheel: 30, canDown: false };
    expect(stalls([at(0, 'z', atEnd), at(1, 'z', atEnd), at(2, 'z', atEnd), at(3, 'z')])).toBe(0);
    // Up is still possible at the bottom: an up wheel that does not move is a stall.
    const up = { wheel: -30, canDown: false };
    expect(stalls([at(0, 'z', up), at(1, 'z', up), at(2, 'z', up), at(3, 'z')])).toBe(2);
    expect(stalls([at(0, null), at(1, null, { wheel: 30 }), at(2, null)])).toBe(0);
  });

  it('judges a thumb drag by the pointer inside the drag range', () => {
    const drag = { lo: 100, hi: 400 };
    const moving = [
      at(0, 'r0', { y: 100 }),
      at(1, 'r1', { y: 120 }),
      at(2, 'r2', { y: 140 }),
      at(3, 'r3', { y: 160 }),
      at(4, 'r3', { y: 160 }),
    ];
    expect(stalls(moving, drag)).toBe(0);
    const stuck = [
      at(0, 'r0', { y: 100 }),
      at(1, 'r0', { y: 120 }),
      at(2, 'r0', { y: 140 }),
      at(3, 'r0', { y: 160 }),
      at(4, 'r0', { y: 160 }),
    ];
    expect(stalls(stuck, drag)).toBe(3);
    // Past the range's end the thumb is at the last row: no stall.
    const past = [
      at(0, 'end', { y: 400 }),
      at(1, 'end', { y: 410 }),
      at(2, 'end', { y: 420 }),
      at(3, 'end', { y: 430 }),
    ];
    expect(stalls(past, drag)).toBe(0);
    // Without the range, pointer moves are not input.
    expect(stalls(stuck)).toBe(0);
  });

  it('counts the frames with input after the first sample', () => {
    const drag = { lo: 100, hi: 400 };
    const s = [
      at(0, 'r0', { y: 100 }),
      at(1, 'r0', { y: 120 }),
      at(2, 'r1', { y: 120, wheel: 30 }),
      at(3, 'r2', { y: 120 }),
      at(4, 'r3', { y: 500 }),
    ];
    expect(inputFrames(s, drag)).toBe(3);
    expect(inputFrames(s)).toBe(1);
    expect(inputFrames([at(0, 'a'), at(1, 'a', { wheel: 30 })])).toBe(1);
    expect(inputFrames([at(0, 'a', { wheel: 30 })])).toBe(0);
  });
});

describe('sampleGaps', () => {
  const w = { wheel: 30 };

  it('finds none in a recording with a delivery and a position for every frame', () => {
    expect(sampleGaps([at(0, 'a'), at(1, 'b', w), at(2, 'c', w), at(3, 'c')])).toEqual({
      noBaseline: false,
      missing: 0,
      nullTops: 0,
    });
  });

  it('has no pre-input baseline when input arrives in sample 0, or sample 0 shows nothing', () => {
    expect(sampleGaps([at(0, 'a', w), at(1, 'b', w)]).noBaseline).toBe(true);
    expect(sampleGaps([at(0, 'a', { pointer: 1 }), at(1, 'b')]).noBaseline).toBe(true);
    expect(sampleGaps([at(0, null), at(1, 'b', w)]).noBaseline).toBe(true);
    expect(sampleGaps([at(0, 'a', { observed: false }), at(1, 'b', w)]).noBaseline).toBe(true);
    expect(sampleGaps([]).noBaseline).toBe(true);
    expect(sampleGaps([at(0, 'a'), at(1, 'b', w)]).noBaseline).toBe(false);
  });

  it('counts a frame whose position was not delivered, or whose frame id was skipped', () => {
    const lost = [at(0, 'a'), at(1, null, { ...w, observed: false }), at(2, 'c', w)];
    expect(sampleGaps(lost).missing).toBe(1);
    const skipped = [at(0, 'a'), at(1, 'b', w), at(3, 'c', w)];
    expect(sampleGaps(skipped).missing).toBe(1);
    expect(sampleGaps([]).missing).toBe(1);
  });

  it('counts an input frame, or its baseline, with no row shown', () => {
    expect(sampleGaps([at(0, 'a'), at(1, null, w), at(2, 'c', w)]).nullTops).toBe(2);
    expect(sampleGaps([at(0, null), at(1, 'b', w)]).nullTops).toBe(1);
    // Without input a frame with no row shown is not judged.
    expect(sampleGaps([at(0, 'a'), at(1, null), at(2, 'a')]).nullTops).toBe(0);
    // A drag's pointer move is input.
    const drag = { lo: 0, hi: 100 };
    expect(sampleGaps([at(0, 'a', { y: 10 }), at(1, null, { y: 20 })], drag).nullTops).toBe(1);
  });
});

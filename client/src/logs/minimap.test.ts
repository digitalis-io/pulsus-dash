// unit:log-minimap (T26 §10; T26-001, T26-002, T26-004): the buffer's error prefix counts, the bins
// and bars, the match source, the viewport box and the row under a point.
import { describe, expect, it } from 'vitest';
import type { LogLevel } from '../data/logFrame';
import { logFrame, type FrameRow } from '../test/logFrames';
import { LogBuffer } from './logBuffer';
import {
  MINIMAP_MAX_BINS,
  barLength,
  boxOf,
  heldSource,
  matchSource,
  minimapBins,
  rowAtY,
  sequenceSource,
  type MinimapSource,
} from './minimap';
import { DedupeIndex, heldSequence } from './dedupe';

/** Fixture J (T26 §10). */
const J_LEVELS: readonly LogLevel[] = [
  'info',
  'error',
  'info',
  'info',
  'critical',
  'info',
  'warn',
  'info',
  'info',
  'error',
];
const J_LINES = [
  '{"a":1,"b":{"c":[1,2.50,{}]},"d":"x\\u00e9","e":12345678901234567890}',
  '[]',
  'level=info msg="a b" n=3',
];

function fixtureJ(): FrameRow[] {
  return J_LEVELS.map((level, i) => ({
    ts: 1767229200000000000n - BigInt(i),
    level,
    line: J_LINES[i] ?? `plain line ${String(i)}`,
  }));
}

/** Fixture J held in two pages, 4 + 6 rows. */
function bufferJ(): LogBuffer {
  const rows = fixtureJ();
  const b = new LogBuffer();
  expect(b.accept(0, { frame: logFrame(rows.slice(0, 4)), cursor: 'c1' }, null)).toBe('first');
  expect(b.accept(1, { frame: logFrame(rows.slice(4)), cursor: null }, null)).toBe('appended');
  return b;
}

/** A source of `n` rows whose errors are the sorted rows of `errors`. */
function sparseSource(n: number, errors: readonly number[]): MinimapSource {
  const below = (i: number): number => {
    let c = 0;
    for (const e of errors) if (e < i) c += 1;
    return c;
  };
  return {
    length: n,
    errorsIn: (i0, i1) => below(i1) - below(i0),
    linesIn: (i0, i1) => i1 - i0,
    nextError: (i, dir) =>
      (dir === 1 ? errors.find((e) => e >= i) : [...errors].reverse().find((e) => e <= i)) ?? null,
  };
}

describe('unit:log-minimap', () => {
  it('M1 prefix counts over two pages', () => {
    const b = bufferJ();
    expect(b.errorsIn(0, 10)).toBe(3);
    expect(b.errorsIn(2, 5)).toBe(1);
    expect(b.errorsIn(4, 4)).toBe(0);
    expect(b.errorsIn(-5, 50)).toBe(3);
    expect(b.nextError(2, 1)).toBe(4);
    expect(b.nextError(3, -1)).toBe(1);
    expect(b.nextError(5, 1)).toBe(9);
    expect(b.nextError(10, 1)).toBeNull();
    expect(b.nextError(0, -1)).toBeNull();
    expect(b.nextError(1, 1)).toBe(1);
  });

  it('M1b the held source maps rows from the first held ordinal', () => {
    const src = heldSource(bufferJ());
    expect(src.length).toBe(10);
    expect(src.errorsIn(0, 10)).toBe(3);
    expect(src.linesIn(2, 7)).toBe(5);
    expect(src.nextError(5, 1)).toBe(9);
    expect(src.nextError(8, -1)).toBe(4);
  });

  it('M2 bins and bars', () => {
    const src = heldSource(bufferJ());
    expect([...minimapBins(src, 5)]).toEqual([0.5, 0, 0.5, 0, 0.5]);
    const bars = [...minimapBins(src, 5)].map((d) => barLength(d, 0.5, 12));
    expect(bars).toEqual([12, 0, 12, 0, 12]);
    // n ≤ B: each row is its own bin.
    expect([...minimapBins(src, 20)]).toEqual([0, 1, 0, 0, 1, 0, 0, 0, 0, 1]);
    expect(minimapBins(heldSource(new LogBuffer()), 20).length).toBe(0);
    expect(MINIMAP_MAX_BINS).toBe(2048);
  });

  it('M3 one error survives', () => {
    const src = sparseSource(1_000_000, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 500_000]);
    const d = minimapBins(src, 1000);
    expect(d.length).toBe(1000);
    const dmax = Math.max(...d);
    expect(barLength(d[500] ?? 0, dmax, 12)).toBe(2);
    expect(barLength(d[0] ?? 0, dmax, 12)).toBe(12);
    expect(barLength(d[1] ?? 0, dmax, 12)).toBe(0);
  });

  it('M4 match source', () => {
    const src = matchSource(bufferJ(), [1, 4, 7], 3);
    expect(src.length).toBe(3);
    expect(src.errorsIn(0, 3)).toBe(2);
    expect(src.linesIn(0, 3)).toBe(3);
    expect(src.nextError(1, 1)).toBe(1);
    expect(src.nextError(2, 1)).toBeNull();
    expect(src.nextError(2, -1)).toBe(1);
    // Only the first n matches are the shown list.
    expect(matchSource(bufferJ(), [1, 4, 7], 1).errorsIn(0, 3)).toBe(1);
  });

  it('M5 box and pointer', () => {
    expect(boxOf(100, 20, 1000, 500)).toEqual({ y: 50, h: 10 });
    expect(boxOf(0, 20, 1_000_000, 500).h).toBe(4);
    // The box stays inside the strip.
    const end = boxOf(999_999, 20, 1_000_000, 500);
    expect(end.y + end.h).toBeLessThanOrEqual(500);
    expect(rowAtY(250, 500, 1000)).toBe(500);
    expect(rowAtY(-3, 500, 1000)).toBe(0);
    expect(rowAtY(800, 500, 1000)).toBe(999);
  });
});

// unit:log-stream-dedupe (T26 §10 "minimap counts", T26-026; #372): a source over the groups of
// fixture K under Exact: a row stands for its group's lines and errors.
describe('unit:log-stream-dedupe sequenceSource', () => {
  it('fixture K, Exact: linesIn(0,7) 10, errorsIn(0,7) 2; Next error from 0 is row 3', () => {
    const lines = [
      'GET /a 200 12ms',
      'GET /a 200 12ms',
      'GET /a 200 15ms',
      'GET /b 404 3ms',
      'GET /b 404 3ms',
      'GET /b 404 3ms',
      'user=alice logged in',
      'user=bob logged in',
      'GET /a 200 12ms',
      'GET /a 200 12ms',
    ];
    const b = new LogBuffer();
    b.accept(
      0,
      {
        frame: logFrame(
          lines.map((line, i) => ({
            ts: BigInt(100 - i),
            level: i === 4 || i === 5 ? ('error' as const) : ('info' as const),
            line,
          })),
        ),
        cursor: null,
      },
      null,
    );
    const x = new DedupeIndex('exact');
    while (!x.step(b, heldSequence(b), 100));
    const src = sequenceSource(b, x.view(), 7);
    expect(src.length).toBe(7);
    expect(src.linesIn(0, 7)).toBe(10);
    expect(src.errorsIn(0, 7)).toBe(2);
    expect(src.errorsIn(3, 4)).toBe(2);
    expect(src.linesIn(0, 1)).toBe(2);
    expect(src.nextError(0, 1)).toBe(3);
    expect(src.nextError(6, -1)).toBe(3);
    expect(src.nextError(4, 1)).toBeNull();
    // Bins over rows: the error group's bin is all errors.
    expect(Array.from(minimapBins(src, 7))).toEqual([0, 0, 0, 1, 0, 0, 0]);
    // Only the first `n` rows are mapped.
    expect(sequenceSource(b, x.view(), 3).linesIn(0, 7)).toBe(4);
  });
});

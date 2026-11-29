// unit:log-filter (#288): the line matcher and the incremental index over the held buffer.
import { describe, expect, it } from 'vitest';
import { logFrame, pageRows, type FrameRow } from '../test/logFrames';
import { LogBuffer, type PageResult } from './logBuffer';
import { LineFilterIndex, lineMatcher, narrows } from './lineFilter';

const page = (rows: readonly FrameRow[], cursor: string | null): PageResult => ({
  frame: logFrame(rows),
  cursor,
});

/** Rows whose line is `line <k>.<i>` with `hit` in every tenth. */
const tenth = (k: number, n: number): FrameRow[] =>
  pageRows(k, n, (i) => (i % 10 === 0 ? `line ${String(i)} Hit` : `line ${String(i)}`));

function run(index: LineFilterIndex, b: LogBuffer): void {
  for (let i = 0; i < 1000 && !index.step(b, 7); i += 1);
}

describe('unit:log-filter', () => {
  it('F1 matcher: empty is no filter; a literal, case-insensitive substring', () => {
    expect(lineMatcher('')).toBeNull();
    const m = lineMatcher('Time Out');
    expect(m?.test('request time out after 2s')).toBe(true);
    expect(m?.test('TIME OUT')).toBe(true);
    expect(m?.test('timeout')).toBe(false);
    // Regular-expression syntax is literal text.
    const dot = lineMatcher('a.b(');
    expect(dot?.test('xa.b(y')).toBe(true);
    expect(dot?.test('axb(')).toBe(false);
    // Spaces are part of the text.
    expect(lineMatcher(' ')?.test('a b')).toBe(true);
    expect(lineMatcher(' ')?.test('ab')).toBe(false);
  });

  it('F2 narrows: a longer text containing the previous one, any case', () => {
    const a = lineMatcher('err');
    const b = lineMatcher('ERROR');
    const c = lineMatcher('warn');
    if (a === null || b === null || c === null) throw new Error('matcher');
    expect(narrows(a, b)).toBe(true);
    expect(narrows(b, a)).toBe(false);
    expect(narrows(a, c)).toBe(false);
  });

  it('F3 scans the held range in steps; matches in page order', () => {
    const b = new LogBuffer();
    b.accept(0, page(tenth(0, 50), 'c1'), null);
    const m = lineMatcher('hit');
    if (m === null) throw new Error('matcher');
    const index = new LineFilterIndex(m);
    expect(index.step(b, 20)).toBe(false);
    expect(index.ords).toEqual([0, 10]);
    run(index, b);
    expect(index.complete).toBe(true);
    expect(index.ords).toEqual([0, 10, 20, 30, 40]);
    expect(index.scanned).toBe(50);
  });

  it('F4 an appended page is scanned, an evicted page is dropped', () => {
    const b = new LogBuffer({ entries: 60 });
    b.accept(0, page(tenth(0, 50), 'c1'), null);
    const m = lineMatcher('hit');
    if (m === null) throw new Error('matcher');
    const index = new LineFilterIndex(m);
    run(index, b);
    b.accept(1, page(tenth(1, 50), 'c2'), null);
    // Page 0 is evicted: ordinals 50…99 are held.
    expect(b.firstOrd).toBe(50);
    expect(index.step(b, 1000)).toBe(true);
    expect(index.ords).toEqual([50, 60, 70, 80, 90]);
    expect(index.scanned).toBe(50);
  });

  it('F5 a re-fetched head page is scanned before the held matches', () => {
    const b = new LogBuffer({ entries: 60 });
    b.accept(0, page(tenth(0, 50), 'c1'), null);
    b.accept(1, page(tenth(1, 50), 'c2'), null);
    const m = lineMatcher('hit');
    if (m === null) throw new Error('matcher');
    const index = new LineFilterIndex(m);
    run(index, b);
    expect(index.ords).toEqual([50, 60, 70, 80, 90]);
    // The head re-fetch evicts page 1 at the tail.
    expect(b.accept(0, page(tenth(0, 50), 'c1'), null)).toBe('prepended');
    run(index, b);
    expect(index.ords).toEqual([0, 10, 20, 30, 40]);
  });

  it('F6 refine: a narrower text tests only the previous matches', () => {
    const b = new LogBuffer();
    b.accept(0, page(tenth(0, 100), null), null);
    const wide = lineMatcher('hit');
    const narrow = lineMatcher('0 hit');
    if (wide === null || narrow === null) throw new Error('matcher');
    const index = new LineFilterIndex(wide);
    run(index, b);
    const refined = LineFilterIndex.refine(index, narrow, b);
    expect(refined.complete).toBe(true);
    expect(refined.ords).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90]);
    expect(LineFilterIndex.refine(index, lineMatcher('20 hit') ?? wide, b).ords).toEqual([20]);
    // Not narrower: a new scan.
    const other = LineFilterIndex.refine(index, lineMatcher('line 1') ?? wide, b);
    expect(other.complete).toBe(false);
    expect(other.ords).toEqual([]);
  });
});

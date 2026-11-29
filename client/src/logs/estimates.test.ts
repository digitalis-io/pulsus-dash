// unit:log-stream (plan #66 Part B §3.5): the wrapped-row estimate cache stays bounded.
import { describe, expect, it } from 'vitest';
import { RowEstimates, lineRowsOf } from './estimates';
import { wrapLines } from './logBuffer';

const filled = (from: number, to: number): RowEstimates => {
  const e = new RowEstimates();
  for (let o = from; o < to; o += 1) e.set(o, 20 + o);
  return e;
};

describe('RowEstimates', () => {
  it('keeps the estimates inside the retained range only', () => {
    const e = filled(0, 100);
    e.retain(30, 60);
    expect(e.size).toBe(30);
    expect(e.get(29)).toBeUndefined();
    expect(e.get(30)).toBe(50);
    expect(e.get(59)).toBe(79);
    expect(e.get(60)).toBeUndefined();
  });

  it('stays bounded over a window moving without end, in both directions', () => {
    const e = new RowEstimates();
    for (let k = 0; k < 50; k += 1) {
      for (let o = k * 1000; o < k * 1000 + 2000; o += 1) e.set(o, 20);
      e.retain(k * 1000, k * 1000 + 2000);
      expect(e.size).toBe(2000);
    }
    // A head re-fetch: the last window [49 000, 51 000) moves back by a page.
    e.retain(48_000, 50_000);
    expect(e.size).toBe(1000);
    for (let o = 48_000; o < 49_000; o += 1) e.set(o, 20);
    e.retain(48_000, 50_000);
    expect(e.size).toBe(2000);
    expect(e.get(47_999)).toBeUndefined();
    expect(e.get(50_000)).toBeUndefined();
  });

  it('drops everything when the retained range is empty or disjoint', () => {
    const e = filled(0, 10);
    e.retain(1_000_000, 1_000_010);
    expect(e.size).toBe(0);
    e.set(5, 20);
    e.retain(5, 5);
    expect(e.size).toBe(0);
  });
});

// unit:log-stream-json (T26-009, #370): a row's lines before it is measured.
describe('lineRowsOf', () => {
  const row = { wrapUnits: 250, breaks: 0 };
  it('unwrapped: one line, or the printed lines of a prettified row', () => {
    expect(lineRowsOf(row, 0, false, 80)).toBe(1);
    expect(lineRowsOf(row, 12, false, 80)).toBe(12);
    expect(lineRowsOf(row, 100, false, 80)).toBe(100);
  });

  it('wrapped: the wrap bound, plus the printed line breaks, at most 100', () => {
    expect(lineRowsOf(row, 0, true, 80)).toBe(wrapLines(row, 80));
    expect(lineRowsOf(row, 12, true, 80)).toBe(wrapLines(row, 80) + 11);
    expect(lineRowsOf(row, 100, true, 80)).toBe(100);
  });
});

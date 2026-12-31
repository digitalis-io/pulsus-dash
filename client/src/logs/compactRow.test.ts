// unit:log-stream on a phone (T26-010).
import { describe, expect, it } from 'vitest';
import { compactRowPx, shortLogTime } from './compactRow';

describe('unit:log-stream compact rows', () => {
  it('are taken for two rows of text at most, or for all of it', () => {
    expect([1, 2, 9].map((n) => compactRowPx(n, false))).toEqual([46, 64, 64]);
    expect(compactRowPx(9, true)).toBe(190);
  });

  it('say the day only over more than one', () => {
    const time = '2026-01-02 03:04:05.678';
    expect(shortLogTime(time, 86_400_000)).toBe('03:04:05');
    expect(shortLogTime(time, 86_400_001)).toBe('01-02 03:04:05');
  });
});

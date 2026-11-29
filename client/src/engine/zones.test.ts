/** The engine's zone tables (#69 Part 1 §4.1): the 2026 London and Lord Howe transitions. */
import { describe, expect, it } from 'vitest';
import { windowZone, zoneOffset, zoneTable } from './zones';

describe('zone tables', () => {
  it('finds the 2026 London transitions to the ms', () => {
    const t = zoneTable('Europe/London', Date.UTC(2026, 0, 1), Date.UTC(2026, 11, 31));
    expect(t).toEqual([
      [Date.UTC(2026, 0, 1), 0],
      [Date.UTC(2026, 2, 29, 1), 3_600_000],
      [Date.UTC(2026, 9, 25, 1), 0],
    ]);
  });

  it('half-hour offsets and their 30-minute change (Lord Howe)', () => {
    expect(zoneOffset('Australia/Lord_Howe', Date.UTC(2026, 6, 1))).toBe(10.5 * 3_600_000);
    expect(zoneOffset('Australia/Lord_Howe', Date.UTC(2026, 0, 1))).toBe(11 * 3_600_000);
    expect(zoneOffset('Asia/Kolkata', Date.UTC(2026, 0, 1))).toBe(5.5 * 3_600_000);
  });

  it('covers the window ± one span and stays within 64 pairs', () => {
    const w = windowZone('America/New_York', Date.UTC(2026, 0, 1), Date.UTC(2031, 0, 1));
    expect(w.length).toBeLessThanOrEqual(64);
    expect(w[0]?.[0]).toBe(Date.UTC(2026, 0, 1) - (Date.UTC(2031, 0, 1) - Date.UTC(2026, 0, 1)));
    expect(windowZone('UTC', 0, 1000)).toEqual([[-1000, 0]]);
  });
});

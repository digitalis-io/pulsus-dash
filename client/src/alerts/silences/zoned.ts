/**
 * Local times of a zone: a day as the number of days since 1970, and the minutes from its midnight. As the server
 * (`silences/schedule.go`), a time that a clock change leaves out is the moment of the change; of one that comes twice a start is
 * the first and an end the second.
 */
import { fromAbsolute } from '@internationalized/date';

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
/** Minutes of a day. */
export const DAY_MIN = 1440;

export interface Local {
  readonly day: number;
  readonly min: number;
}

/** What the zone is ahead of UTC at a moment, in ms. */
const offsetAt = (ms: number, zone: string): number => fromAbsolute(ms, zone).offset;

export function localOf(ms: number, zone: string): Local {
  const wall = ms + offsetAt(ms, zone);
  const day = Math.floor(wall / DAY);
  return { day, min: Math.floor((wall - day * DAY) / MIN) };
}

/** The first moment of (lo, hi] with another offset than `lo`. */
function changeIn(lo: number, hi: number, zone: string): number {
  const before = offsetAt(lo, zone);
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (offsetAt(mid, zone) === before) lo = mid;
    else hi = mid;
  }
  return hi;
}

/** The moment at which the clocks of the zone show `min` minutes into `day`; `min` may go past the day. */
export function momentOf(day: number, min: number, zone: string, which: 'start' | 'end'): number {
  const wall = day * DAY + min * MIN;
  const [lo, hi] = [wall - DAY, wall + DAY];
  const hits = [offsetAt(lo, zone), offsetAt(hi, zone)]
    .map((o) => wall - o)
    .filter((ms) => ms + offsetAt(ms, zone) === wall)
    .sort((a, b) => a - b);
  const hit = which === 'start' ? hits[0] : hits.at(-1);
  return hit ?? changeIn(lo, hi, zone);
}

/** Monday is 0. */
export const weekdayOf = (day: number): number => (((day + 3) % 7) + 7) % 7;

export interface YearDay {
  readonly year: number;
  /** January is 0. */
  readonly month: number;
  readonly date: number;
}

export function dateOf(day: number): YearDay {
  const d = new Date(day * DAY);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth(), date: d.getUTCDate() };
}

export const dayOf = (year: number, month: number, date: number): number =>
  Math.round(Date.UTC(year, month, date) / DAY);

export function daysInMonth(day: number): number {
  const { year, month } = dateOf(day);
  return dateOf(dayOf(year, month + 1, 0)).date;
}

/** `2026-12-31`. */
export const isoOf = (day: number): string => new Date(day * DAY).toISOString().slice(0, 10);
export const dayOfIso = (iso: string): number => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY);

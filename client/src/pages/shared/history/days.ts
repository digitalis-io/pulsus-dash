/** The rows of a history by day, and the names of the days. */
import { formatDate, formatDayMonth } from '../../../i18n/format';
import { tbh } from './text';

const HOUR = 3_600_000;

export interface Day<R> {
  readonly day: string;
  readonly rows: readonly [R, ...R[]];
}

/** Rows that are in order, cut where the day changes. */
export function byDay<R>(
  rows: readonly R[],
  timeOf: (r: R) => number,
  dayOf: (ms: number) => string,
): readonly Day<R>[] {
  const out: { day: string; rows: [R, ...R[]] }[] = [];
  for (const r of rows) {
    const day = dayOf(timeOf(r));
    const last = out.at(-1);
    if (last?.day === day) last.rows.push(r);
    else out.push({ day, rows: [r] });
  }
  return out;
}

/** The day before the one of `now`: a day has 23 to 25 hours. */
function dayBefore(now: number, dayOf: (ms: number) => string): string {
  const today = dayOf(now);
  for (let h = 1; h < 26; h++) if (dayOf(now - h * HOUR) !== today) return dayOf(now - h * HOUR);
  return '';
}

/** The name of a day, which has the time `at`: "Today", "Yesterday", or its date, without the year of `now`. */
export function dayNames(now: number, timeZone: string): (day: string, at: number) => string {
  const dayOf = (ms: number): string => formatDate(ms, timeZone);
  const today = dayOf(now);
  const yesterday = dayBefore(now, dayOf);
  return (day, at) => {
    if (day === today) return tbh('today');
    if (day === yesterday) return tbh('yesterday');
    return day.slice(-4) === today.slice(-4) ? formatDayMonth(at, timeZone) : day;
  };
}

/**
 * Time-axis ticks (plan #58 Appendix A §A.4, VIZ-013). Candidates are generated on the local wall
 * clock and converted with `'compatible'` disambiguation, so DST days keep round local labels; a
 * candidate that does not move forward in time (the repeated hour) is dropped, and a greedy pass
 * keeps the labels apart.
 */
import {
  fromAbsolute,
  toCalendarDateTime,
  toZoned,
  type CalendarDateTime,
} from '@internationalized/date';
import { formatDayMonth, formatHourMinute, formatTime } from '../../i18n/format';

export interface TimeTick {
  readonly ms: number;
  readonly x: number;
  readonly label: string;
  readonly major: boolean;
}

export const SUB_DAY_STEPS_S: readonly number[] = [
  1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200,
];
export const DAY_STEPS: readonly number[] = [1, 2, 7, 14];

const DAY_MS = 86_400_000;

export interface Step {
  readonly kind: 'sub' | 'day';
  /** Seconds for sub-day steps, days for day steps. */
  readonly n: number;
  readonly ms: number;
}

export const STEPS: readonly Step[] = [
  ...SUB_DAY_STEPS_S.map((n) => ({ kind: 'sub' as const, n, ms: n * 1000 })),
  ...DAY_STEPS.map((n) => ({ kind: 'day' as const, n, ms: n * DAY_MS })),
];

export interface Args {
  fromMs: number;
  toMs: number;
  widthPx: number;
  timeZone: string;
  measure: (s: string) => number;
  minGapPx: number;
}

function sampleWidth(s: Step, a: Args): number {
  if (s.kind === 'day') return a.measure(formatDayMonth(a.fromMs, a.timeZone));
  if (s.n < 60) return a.measure('00:00:00');
  return Math.max(
    a.measure('00:00'),
    a.measure(formatDayMonth(a.fromMs, a.timeZone)),
    a.measure(formatDayMonth(a.toMs, a.timeZone)),
  );
}

function isMidnight(ms: number, tz: string): boolean {
  const c = fromAbsolute(ms, tz);
  return c.hour === 0 && c.minute === 0 && c.second === 0 && c.millisecond === 0;
}

/**
 * Which instants of a sub-day step can carry a label in a plot about as wide as one: told from the
 * wall clock alone, so that a search through thousands of instants converts few of them (#774).
 */
type MayFit = (secondOfDay: number, ms: number) => boolean;

/** The most a wall clock moves against the instants in a window (a zone's clock changes). */
const ZONE_SHIFT_MS = 3 * 3_600_000;

interface Candidate {
  readonly ms: number;
  readonly label: string;
  readonly major: boolean;
}

/**
 * One draw's view of the wall clock (#785): each local midnight is converted once, whichever steps
 * meet it, and gives the other instants of its day, unless the clocks change on that day.
 */
interface WallClock {
  /** The window's start, in seconds after its local midnight. */
  readonly startS: number;
  /** The start's local date as a day number. */
  readonly startDay: number;
  /** The instant `seconds` of wall clock after the start's midnight, and whether it is a midnight. */
  at(seconds: number): Instant;
  /** The day label of an instant. */
  dayLabel(ms: number): string;
}

interface Instant {
  readonly ms: number;
  readonly midnight: boolean;
}

function wallClock(a: Args): WallClock {
  const tz = a.timeZone;
  const start = toCalendarDateTime(fromAbsolute(a.fromMs, tz));
  const first: CalendarDateTime = start.set({ hour: 0, minute: 0, second: 0, millisecond: 0 });
  // A time that a clock change skips is another time, so whether it is midnight is read back.
  const convert = (seconds: number): Instant => {
    const ms = toZoned(first.add({ seconds }), tz, 'compatible').toDate().getTime();
    return { ms, midnight: isMidnight(ms, tz) };
  };
  const midnights = new Map<number, Instant>();
  const midnightOf = (day: number): Instant => {
    let m = midnights.get(day);
    if (m === undefined) midnights.set(day, (m = convert(day * 86_400)));
    return m;
  };
  const days = new Map<number, string>();
  return {
    startS: start.hour * 3600 + start.minute * 60 + start.second,
    startDay: Date.UTC(start.year, start.month - 1, start.day) / DAY_MS,
    at: (seconds) => {
      const day = Math.floor(seconds / 86_400);
      const m = midnightOf(day);
      const since = seconds - day * 86_400;
      if (since === 0) return m;
      return m.midnight && midnightOf(day + 1).ms - m.ms === DAY_MS
        ? { ms: m.ms + since * 1000, midnight: false }
        : convert(seconds);
    },
    dayLabel: (ms) => {
      let label = days.get(ms);
      if (label === undefined) days.set(ms, (label = formatDayMonth(ms, tz)));
      return label;
    },
  };
}

/** Candidate instants and labels for one step, up to the first instant past `toMs`. */
function candidates(s: Step, a: Args, clock: WallClock, mayFit?: MayFit): Candidate[] {
  const tz = a.timeZone;
  const out: Candidate[] = [];
  const limit = 10_000;
  if (s.kind === 'sub') {
    const first = Math.floor(clock.startS / s.n) * s.n;
    for (let i = 0; i < limit; i++) {
      const seconds = first + i * s.n;
      if (mayFit !== undefined) {
        const about = a.fromMs + (seconds - clock.startS) * 1000;
        if (about > a.toMs + ZONE_SHIFT_MS) break;
        if (!mayFit(seconds % 86_400, about)) continue;
      }
      const { ms, midnight } = clock.at(seconds);
      if (ms > a.toMs) break;
      const major = s.n >= 60 && midnight;
      const label =
        s.n < 60 ? formatTime(ms, tz) : major ? clock.dayLabel(ms) : formatHourMinute(ms, tz);
      out.push({ ms, label, major });
    }
    return out;
  }
  let day = 0;
  while ((clock.startDay + day) % s.n !== 0) day += 1;
  for (let i = 0; i < limit; i++) {
    const { ms } = clock.at((day + i * s.n) * 86_400);
    if (ms > a.toMs) break;
    out.push({ ms, label: clock.dayLabel(ms), major: true });
  }
  return out;
}

/** The step's labelled ticks that fit inside the plot, apart from each other. */
export function ticksFor(
  s: Step,
  a: Args,
  mayFit?: MayFit,
  clock: WallClock = wallClock(a),
): TimeTick[] {
  const range = a.toMs - a.fromMs;
  const kept: TimeTick[] = [];
  let lastMs = -Infinity;
  for (const c of candidates(s, a, clock, mayFit)) {
    if (c.ms <= lastMs) continue;
    lastMs = c.ms;
    const x = ((c.ms - a.fromMs) / range) * a.widthPx;
    const w = a.measure(c.label);
    if (x - w / 2 < 0 || x + w / 2 > a.widthPx) continue;
    kept.push({ ms: c.ms, x, label: c.label, major: c.major });
  }
  const out: TimeTick[] = [];
  let right = -Infinity;
  for (const t of kept) {
    const w = a.measure(t.label);
    if (t.x - w / 2 - right < a.minGapPx) continue;
    out.push(t);
    right = t.x + w / 2;
  }
  return out;
}

/** The index in `STEPS` of the smallest step whose labels fit side by side, else the largest. */
export function firstStep(a: Args): number {
  const range = a.toMs - a.fromMs;
  const i = STEPS.findIndex((s) => (a.widthPx * s.ms) / range >= sampleWidth(s, a) + a.minGapPx);
  return i < 0 ? STEPS.length - 1 : i;
}

const two = (n: number): string => String(n).padStart(2, '0');

/** The narrowest width of each form of label, in the font's narrowest digit. */
function narrowestLabels(a: Args): { minutes: number; seconds: number; day: number } {
  let d = '0';
  for (let k = 1; k < 10; k++) if (a.measure(String(k)) < a.measure(d)) d = String(k);
  const month = (m: number): string =>
    formatDayMonth(Date.UTC(2026, m, 1), 'UTC').replace(/^\d+/, d);
  return {
    minutes: a.measure(`${d}${d}:${d}${d}`),
    seconds: a.measure(`${d}${d}:${d}${d}:${d}${d}`),
    day: Math.min(...Array.from({ length: 12 }, (_, m) => a.measure(month(m)))),
  };
}

/** `MayFit` for step `s`: the label's own width, and the room it has at about that instant. */
function mayFitIn(
  s: Step,
  a: Args,
  { minutes, seconds, day }: ReturnType<typeof narrowestLabels>,
  widths: Map<number, number>,
): MayFit {
  const pxPerMs = a.widthPx / (a.toMs - a.fromMs);
  const slack = ZONE_SHIFT_MS * pxPerMs + 1;
  return (secondOfDay, ms) => {
    let w = seconds;
    if (s.n >= 60 && secondOfDay === 0) {
      // Midnight carries the day, or a time when a clock change skips it.
      w = Math.min(minutes, day);
    } else if (s.n >= 60) {
      const known = widths.get(secondOfDay);
      w =
        known ??
        a.measure(
          `${two(Math.floor(secondOfDay / 3600))}:${two(Math.floor(secondOfDay / 60) % 60)}`,
        );
      if (known === undefined) widths.set(secondOfDay, w);
    }
    const x = (ms - a.fromMs) * pxPerMs;
    return w <= a.widthPx && x >= w / 2 - slack && x <= a.widthPx - w / 2 + slack;
  };
}

/**
 * Ticks for the window, using the smallest step whose labels fit. If that step leaves no tick
 * inside the plot (a window shorter than the step), smaller steps are tried; the greedy pass keeps
 * their labels apart. Only a plot about as narrow as one label gets far into that search, and on
 * every frame: it ends at once when no form of label fits, and otherwise looks only at instants whose
 * label may fit (#774: converting every one took up to two seconds a frame).
 */
export function timeTicks(a: Args): TimeTick[] {
  const range = a.toMs - a.fromMs;
  if (!(range > 0) || !(a.widthPx > 0)) return [];
  const first = firstStep(a);
  let narrowest: ReturnType<typeof narrowestLabels> | null = null;
  const widths = new Map<number, number>();
  const clock = wallClock(a);
  for (let i = first; i >= 0; i--) {
    const s = STEPS[i];
    if (s === undefined) continue;
    let mayFit: MayFit | undefined;
    if (i < first) {
      narrowest ??= narrowestLabels(a);
      const { minutes, seconds, day } = narrowest;
      if (Math.min(minutes, day) > a.widthPx) return [];
      if (s.kind === 'sub') {
        if (s.n < 60 && seconds > a.widthPx) return [];
        mayFit = mayFitIn(s, a, narrowest, widths);
      }
    }
    const ticks = ticksFor(s, a, mayFit, clock);
    if (ticks.length > 0) return ticks;
  }
  return [];
}

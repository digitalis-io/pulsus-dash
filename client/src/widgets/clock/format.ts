/**
 * The clock's text (T24 §4.3, T24-010, T24-012, T24-013; #199): a zone row's time, label, date,
 * UTC offset, day difference and day or night, and the countdown's text and announcements. Pure,
 * through `Intl.DateTimeFormat` (formats cached per option set); en-GB is the only locale.
 */
import type { ClockCountdown, ClockZone } from '../../api/types';
import { t } from '../../i18n/t';

export type HourCycle = 'auto' | 'h12' | 'h23';

export interface ZoneRow {
  /** The zone drawn: the row's `tz`, or the Context zone for `''`. */
  readonly tz: string;
  /** The row's label, else the zone's city; for a zone the browser rejects, that message. */
  readonly label: string;
  readonly time: string;
  /** `Thu 26 Nov`; `''` without the date option. */
  readonly date: string;
  /** `UTC+09:00`, `UTC−05:00` or `UTC`. */
  readonly offset: string;
  /** `+1 day`, `−1 day`, or `''` on the Context zone's date. */
  readonly dayDiff: string;
  /** The zone's hour is outside [06, 18). */
  readonly night: boolean;
  readonly unknown: boolean;
}

const LOCALE = 'en-GB';
const SECOND = 1_000;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

const formats = new Map<string, Intl.DateTimeFormat>();

function format(o: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const k = JSON.stringify(o);
  let f = formats.get(k);
  if (f === undefined) {
    f = new Intl.DateTimeFormat(LOCALE, o);
    formats.set(k, f);
  }
  return f;
}

/** The time of `ms` in `tz`: `21:34`, `21:34:56` or `9:34 pm`. */
export function timeText(ms: number, tz: string, hourCycle: HourCycle, seconds: boolean): string {
  return format({
    timeZone: tz,
    hour: hourCycle === 'h12' ? 'numeric' : '2-digit',
    minute: '2-digit',
    ...(seconds ? { second: '2-digit' } : {}),
    ...(hourCycle === 'auto' ? {} : { hourCycle }),
  }).format(ms);
}

/** Year, month, day and hour (0–23) of `ms` in `tz`. */
function partsOf(ms: number, tz: string): { y: number; m: number; d: number; h: number } {
  const p = format({
    timeZone: tz,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(ms);
  const n = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(p.find((x) => x.type === type)?.value ?? NaN);
  return { y: n('year'), m: n('month'), d: n('day'), h: n('hour') };
}

/** `UTC+09:00`, `UTC−05:00` or `UTC` (the offset's minus is U+2212). */
function offsetText(ms: number, tz: string): string {
  const raw =
    format({ timeZone: tz, timeZoneName: 'longOffset' })
      .formatToParts(ms)
      .find((x) => x.type === 'timeZoneName')?.value ?? 'GMT';
  const utc = raw.replace(/^GMT/u, 'UTC').replace('-', '−');
  return utc === 'UTC+00:00' ? 'UTC' : utc;
}

/** A zone's city: the last part of its name, underscores as spaces (`America/New_York` → `New York`). */
export function cityOf(tz: string): string {
  const last = tz.split('/').at(-1) ?? tz;
  return last.replaceAll('_', ' ');
}

/** Whether the browser knows `tz`. */
export function knownZone(tz: string): boolean {
  try {
    format({ timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * The row of `z` at `now` (T24-010, §4.3): `tz: ''` is the Context zone `ctx`; the day difference
 * is the zone's date − the Context zone's date; night is an hour outside [06, 18) (T24-013).
 */
export function zoneRow(
  now: number,
  z: ClockZone,
  ctx: string,
  o: { readonly hourCycle: HourCycle; readonly seconds: boolean; readonly date: boolean },
): ZoneRow {
  const tz = z.tz === '' ? ctx : z.tz;
  if (!knownZone(tz)) {
    return {
      tz,
      label: t('clock.unknownZone', { tz }),
      time: '',
      date: '',
      offset: '',
      dayDiff: '',
      night: false,
      unknown: true,
    };
  }
  const here = partsOf(now, tz);
  const there = partsOf(now, ctx);
  const days = Math.round(
    (Date.UTC(here.y, here.m - 1, here.d) - Date.UTC(there.y, there.m - 1, there.d)) / DAY,
  );
  const dayDiff =
    days === 0
      ? ''
      : t(Math.abs(days) === 1 ? 'clock.dayDiffOne' : 'clock.dayDiff', {
          sign: days > 0 ? '+' : '−',
          n: Math.abs(days),
        });
  return {
    tz,
    label: z.label !== '' ? z.label : cityOf(tz),
    time: timeText(now, tz, o.hourCycle, o.seconds),
    date: o.date
      ? format({ timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' }).format(now)
      : '',
    offset: offsetText(now, tz),
    dayDiff,
    night: here.h < 6 || here.h >= 18,
    unknown: false,
  };
}

/** A span floored to its largest units (VL-012): `2 d 3 h`, `2 h 15 min`, `12 min`, `42 s`. */
function span(ms: number): string {
  const d = Math.floor(ms / DAY);
  const h = Math.floor((ms % DAY) / HOUR);
  const m = Math.floor((ms % HOUR) / MINUTE);
  const s = Math.floor((ms % MINUTE) / SECOND);
  if (ms >= DAY) return t('clock.span.dh', { d, h });
  if (ms >= HOUR) return t('clock.span.hm', { h, m });
  if (ms >= MINUTE) return t('clock.span.m', { m });
  return t('clock.span.s', { s });
}

/** The countdown's text without `in` for r = to − now > 0 (T24-012): its span, or `now` below 1 s. */
export function countdownCore(r: number): string {
  return r >= SECOND ? span(r) : t('clock.now');
}

/**
 * The countdown to `to` at `now` (T24-012): `in ‹span›`, `now` below a second, else `since ‹HH:MM
 * of to in tz› (‹elapsed›)`.
 */
export function countdownText(to: number, now: number, tz: string, hourCycle: HourCycle): string {
  const r = to - now;
  if (r > 0) return r >= SECOND ? t('clock.in', { span: span(r) }) : t('clock.now');
  return t('clock.since', { time: timeText(to, tz, hourCycle, false), span: span(-r) });
}

/** Where an announcement is due: the text first reads 15, 5 or 1 min (T24-012). */
const MARKS = [16 * MINUTE, 6 * MINUTE, 2 * MINUTE] as const;

/**
 * `'crossing'` when the countdown's text, going from r = `prevR` to `r`, first reads `15 min`,
 * `5 min`, `1 min` or `since … (0 s)` (T24-012); null otherwise. A resume after a crossing while
 * hidden is one crossing.
 */
export function countdownAnnounce(prevR: number, r: number): 'crossing' | null {
  if (prevR > 0 && r <= 0) return 'crossing';
  return MARKS.some((m) => prevR >= m && r < m && r > 0) ? 'crossing' : null;
}

/** The countdown row at `now`, or null when it is past `to` with `after: 'hide'`. */
export function countdownRow(
  now: number,
  c: ClockCountdown,
  tz: string,
  hourCycle: HourCycle,
): { readonly label: string; readonly text: string } | null {
  const to = Date.parse(c.to);
  if (!Number.isFinite(to)) return null;
  if (to - now <= 0 && c.after === 'hide') return null;
  return { label: c.label, text: countdownText(to, now, tz, hourCycle) };
}

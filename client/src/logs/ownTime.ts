/**
 * Does a log line begin with a time of its own? Then the list shows the text as written, without the stored time before it
 * (T26-012). It counts only where it is in sight, and only where it is the stored time in some zone: a duration, an id or
 * another date leaves that in front. Only the first letters are read, by anchored patterns without nested repeats.
 */

/** No more of a line is read, codes for a terminal among it. */
const READ = 240;
/** The time ends within so many letters that are seen, however much room there is. */
export const IN_SIGHT = 60;
/** Fields of a JSON or logfmt line that are looked at, the time among them. */
const FIELDS = 5;
const DAY_MS = 86_400_000;
/** Zones differ by quarters of an hour, from 12 hours behind to 14 before. */
const ZONE_MS = 900_000;
const BEHIND_MS = 12 * 4 * ZONE_MS;
const BEFORE_MS = 14 * 4 * ZONE_MS;
/** It may be so far from the stored one, in whatever zone. */
const LATE_MS = 30_000;

const MM = '(0[1-9]|1[0-2])';
const DD = '(0[1-9]|[12]\\d|3[01])';
const MONTH = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]{0,6}';
const MONTHS = 'janfebmaraprmayjunjulaugsepoctnovdec';
const WEEKDAY = '(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]{0,6},?\\s)?';
const EXACT = '([01]\\d|2[0-3]):([0-5]\\d):([0-6]\\d)';
const LEVEL =
  '(?:trace|trc|verbose|vrb|debug|dbg|info(?:rmation)?|inf|notice|warn(?:ing)?|wrn|err(?:or)?|crit(?:ical)?|crt|fatal|ftl|panic|severe|alert|emerg(?:ency)?|[tdiwefc])(?!\\w)';
const CODE = '\\u001b\\[[\\d;]{0,20}m';
const CODES = new RegExp(CODE, 'g');

/** A day; with the numbers of its groups below. */
const DAYS = [
  // 2027-01-02, 2027/01/02
  `(\\d{4})([-/.])${MM}\\2${DD}`,
  // 02/Jan/2027, 02 Jan 2027
  `(\\d{1,2})([-/. ])${MONTH}\\6(\\d{4})`,
  // 01/02/2027: which of both is the month is not known
  `(\\d{1,2})([/.-])(\\d{1,2})\\10(\\d{4})`,
  // Jan  2, Jan 02, 2027
  `${MONTH}\\s{1,2}(\\d{1,2})(?:,?\\s(\\d{4}))?`,
  // I0102
  `[iwefd](\\d{4})?${MM}${DD}`,
].join('|');
/** Groups 19 to 22. */
const CLOCK = '(2[0-3]|[01]?\\d):([0-5]\\d)(?::([0-6]\\d)(?:[.,]\\d{1,9})?)?(?:\\s?([ap]m))?';
/** 20270102T013400: groups 23 to 28. */
const PACKED = `(\\d{4})${MM}${DD}T([01]\\d|2[0-3])([0-5]\\d)([0-6]\\d)(?:[.,]\\d{1,9})?`;
const DATED = `(?:${WEEKDAY}(?:${DAYS})(?:T|:|,?\\s{1,2}(?:-\\s)?)${CLOCK}|${PACKED})Z?(?!\\w|[.,:]\\d)`;
/** Group 29. */
const DIGITS = '(\\d{10}(?:\\.\\d{1,9})?|\\d{13}|\\d{16}|\\d{19})(?!\\w|[.:/,-]\\w)';
/** One without a day could be how long something took: only as loggers write it. Groups 30 to 32. */
const UNDATED = `${EXACT}(?:[.,]\\d{3,9}(?![\\w.:/-])|\\]|\\s[\\s\\[(|<-]{0,4}${LEVEL})`;

/** Before the time: brackets, a level, colours, the priority of syslog, a process, a protocol; and once a thread. */
const MARK = `(?:${CODE}|<\\d{1,3}>(?:1\\s)?|[\\s\\[\\](<>|:*,-]|${LEVEL}|\\d{1,7}:[a-z]\\s|(?:https?|h2|wss?|grpcs?)\\s)`;
const BEFORE = `${MARK}{0,16}(?:\\[[^\\][]{1,40}\\]${MARK}{0,8})?`;
const START = new RegExp(`^${BEFORE}(?:${DATED}|${DIGITS}|${UNDATED})`, 'i');
const VALUE = new RegExp(`^(?:${DATED}|${DIGITS})`, 'i');

/** An address, or a host with a dot or a port. */
const HOST = '(?=\\S{0,80}[.:]\\S)\\S{1,80}';
/** The fields of an access log before its time: a virtual host perhaps, the address or host, the ident and the user. */
const CALLER = `(?:(?:\\S{1,80}\\s)?(?:${HOST}\\s\\S{1,64}|-\\s-)|\\S{1,80}\\s-)\\s\\S{1,64}`;
const CALLED = `\\[${DD}/${MONTH}/(\\d{4}):${EXACT}`;
/** The common and the combined form, with the request in quotes right after the time. */
const ACCESS = new RegExp(`^${CALLER}\\s${CALLED}(?=\\s[+-]\\d{4}\\]\\s")`, 'i');
/** That of a proxy: the address with its port, and the time to a thousandth. */
const PROXY = new RegExp(`^\\S{3,50}:\\d{1,5}\\s${CALLED}(?=\\.\\d{3}\\])`, 'i');

const NAME = /^(?:@?t|ts|@?time(?:_?stamp)?|date(?:_?time)?|asctime|(?:log|event)_?time)$/i;
const JSON_FIELD =
  /[\s,}]{0,8}"([^"\\]{1,40})"\s{0,4}:\s{0,4}(?:\{\s?"\$date"\s?:\s?)?(?:"((?:[^"\\]|\\.){0,80})"|([\w.+-]{1,40}))/y;
const LOGFMT_FIELD = /\s{0,8}([\w.@-]{1,40})=(?:"([^"\\]{0,80})"|([^\s"]{0,80})(?!\S))/y;

type Parts = readonly (string | undefined)[];

/** Whether a time of the day that is `ms` off is the same in some zone. */
function isZoned(ms: number): boolean {
  const off = ((ms % ZONE_MS) + ZONE_MS) % ZONE_MS;
  return Math.min(off, ZONE_MS - off) <= LATE_MS;
}

/** Whether it is the stored time in some zone. Without a year it is the nearest; without seconds, anywhere in its minute. */
function isNear(atMs: number, year: string | undefined, month: string, day: string, clock: Parts) {
  const word = MONTHS.indexOf(month.toLowerCase());
  const m = word < 0 ? Number(month) - 1 : word / 3;
  const [h = '0', min = '0', s = '30', half] = clock;
  const hour = half === undefined ? Number(h) : (Number(h) % 12) + (/p/i.test(half) ? 12 : 0);
  const stored = new Date(atMs).getUTCFullYear();
  const years = year === undefined ? [stored - 1, stored, stored + 1] : [Number(year)];
  return years.some((y) => {
    const ms = Date.UTC(y, m, Number(day), hour, Number(min), Number(s)) - atMs;
    return ms >= -BEHIND_MS - LATE_MS && ms <= BEFORE_MS + LATE_MS && isZoned(ms);
  });
}

/** Whether what `START` or `VALUE` found is the time of the line. */
function isOwn(g: Parts, atMs: number, rangeMs: number): boolean {
  const clock = g.slice(19, 23);
  if (g[29] !== undefined) {
    const whole = g[29].split('.', 1)[0] ?? '';
    return Math.abs(Number(g[29]) * 10 ** (13 - whole.length) - atMs) <= DAY_MS;
  }
  if (g[30] !== undefined) {
    if (rangeMs > DAY_MS) return false;
    const ms = ((Number(g[30]) * 60 + Number(g[31])) * 60 + Number(g[32])) * 1000;
    return isZoned(ms - atMs);
  }
  if (g[1] !== undefined) return isNear(atMs, g[1], g[3] ?? '', g[4] ?? '', clock);
  if (g[5] !== undefined) return isNear(atMs, g[8], g[7] ?? '', g[5], clock);
  if (g[9] !== undefined) {
    const b = g[11] ?? '';
    return isNear(atMs, g[12], g[9], b, clock) || isNear(atMs, g[12], b, g[9], clock);
  }
  if (g[13] !== undefined) return isNear(atMs, g[15], g[13], g[14] ?? '', clock);
  if (g[17] !== undefined) return isNear(atMs, g[16], g[17], g[18] ?? '', clock);
  return isNear(atMs, g[23], g[24] ?? '', g[25] ?? '', g.slice(26, 29));
}

/** `atMs`: the stored time of the line; `rangeMs`: how long a time the list is of; `letters`: how many of the line are seen. */
export function hasOwnTime(
  line: string,
  atMs: number,
  rangeMs: number,
  letters = IN_SIGHT,
): boolean {
  const most = Math.min(IN_SIGHT, letters);
  // No time is shorter than `01:34:00`.
  if (most < 8) return false;
  const head = line.length > READ ? line.slice(0, READ) : line;
  const isSeen = (end: number): boolean =>
    end <= most || head.slice(0, end).replace(CODES, '').length <= most;
  const start = START.exec(head);
  if (start !== null) return isSeen(start[0].length) && isOwn(start, atMs, rangeMs);
  const call = ACCESS.exec(head) ?? PROXY.exec(head);
  if (call !== null) {
    const [all, day = '', month = '', year, ...clock] = call;
    return isSeen(all.length) && isNear(atMs, year, month, day, clock);
  }
  const open = /^\s{0,8}\{/.exec(head);
  const field = open === null ? LOGFMT_FIELD : JSON_FIELD;
  field.lastIndex = open?.[0].length ?? 0;
  for (let k = 0; k < FIELDS; k += 1) {
    const m = field.exec(head);
    if (m === null || !isSeen(field.lastIndex)) break;
    const value = NAME.test(m[1] ?? '') ? VALUE.exec(m[2] ?? m[3] ?? '') : null;
    if (value !== null && isOwn(value, atMs, rangeMs)) return true;
  }
  return false;
}

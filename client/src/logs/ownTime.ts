/**
 * Does a log line begin with a time of its own? Then the list shows the text as written, without the stored time before it
 * (T26-012). By shape alone; only the first letters are read, by anchored patterns without nested repeats. What could be
 * an id or a number is no time: digits alone count only near the stored time.
 */

/** No more of a line is read. */
const READ = 240;
/** Fields of a JSON or logfmt line that are looked at, the time among them. */
const FIELDS = 5;
const DAY_MS = 86_400_000;

const MM = '(?:0[1-9]|1[0-2])';
const DD = '(?:0[1-9]|[12]\\d|3[01])';
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]{0,6}';
const WEEKDAY = '(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]{0,6},?\\s)?';
const CLOCK = '(?:[01]?\\d|2[0-3]):[0-5]\\d(?::[0-6]\\d(?:[.,]\\d{1,9})?)?';
const EXACT = '(?:[01]\\d|2[0-3]):[0-5]\\d:[0-6]\\d';
const LEVEL =
  '(?:trace|debug|info(?:rmation)?|notice|warn(?:ing)?|err(?:or)?|crit(?:ical)?|fatal|panic|severe|alert|emerg(?:ency)?|[tdiwefc])(?!\\w)';
const CODE = '\\u001b\\[[\\d;]{0,20}m';

/** A day and a time of the day. */
const DATED = [
  // 2027-01-02T01:34:00.971Z, 2027/01/02 01:34:00, 2027-01-02 - 01:34:00
  `\\d{4}([-/.])${MM}\\1${DD}(?:T|:|,?\\s(?:-\\s)?)${CLOCK}`,
  // 20270102T013400Z
  `\\d{4}${MM}${DD}T(?:[01]\\d|2[0-3])[0-5]\\d[0-6]\\d(?:[.,]\\d{1,9})?`,
  // 02/Jan/2027:01:34:00, Sat, 02 Jan 2027 01:34:00
  `${WEEKDAY}\\d{1,2}([-/. ])${MONTH}\\2\\d{4}[:,]?\\s?${CLOCK}`,
  // 01/02/2027 01:34:00
  `\\d{1,2}([/.-])\\d{1,2}\\3\\d{4},?\\s${CLOCK}`,
  // Jan  2 01:34:00, Sat Jan 02 01:34:00.971 2027
  `${WEEKDAY}${MONTH}\\s{1,2}\\d{1,2},?\\s(?:\\d{4},?\\s)?${EXACT}(?:[.,]\\d{1,9})?`,
  // I0102 01:34:00.971
  `[iwefd](?:\\d{4})?${MM}${DD}\\s${EXACT}[.]\\d{3,9}`,
].join('|');
const DATED_END = '(?:\\s?[ap]m)?Z?(?!\\w|[.,:]\\d)';
/** One without a day could be how long something took: only as loggers write it. */
const UNDATED = `${EXACT}(?:[.,]\\d{3,9}(?![\\w.:/-])|\\]|\\s[\\s\\[(|<-]{0,4}${LEVEL})`;
const DIGITS = '(\\d{10}(?:\\.\\d{1,9})?|\\d{13}|\\d{16}|\\d{19})(?!\\w|[.:/,-]\\w)';

/** Before the time: brackets, a level, colours, the priority of syslog. */
const BEFORE = `(?:${CODE}|<\\d{1,3}>(?:1\\s)?|[\\s\\[\\](<>|:*-]|${LEVEL}){0,16}`;
const START = new RegExp(`^${BEFORE}(?:(?:${DATED})${DATED_END}|${UNDATED}|${DIGITS})`, 'i');
const VALUE = new RegExp(`^(?:(?:${DATED})${DATED_END}|${DIGITS})`, 'i');

/** An address, or a host with a dot or a port. */
const HOST = '(?=\\S{0,80}[.:]\\S)\\S{1,80}';
/** The fields of an access log before its time: a virtual host perhaps, the address or host, the ident and the user. */
const CALLER = `(?:(?:\\S{1,80}\\s)?(?:${HOST}\\s\\S{1,64}|-\\s-)|\\S{1,80}\\s-)\\s\\S{1,64}`;
/** The common and the combined form: the request in quotes comes right after the time. */
const ACCESS = new RegExp(
  `^${CALLER}\\s\\[${DD}/${MONTH}/\\d{4}:${EXACT}\\s[+-]\\d{4}\\]\\s"`,
  'i',
);

const NAME = /^(?:@?t|ts|@?time(?:_?stamp)?|date(?:_?time)?|asctime|(?:log|event)_?time)$/i;
const JSON_FIELD = /[\s,]{0,8}"([^"\\]{1,40})"\s{0,4}:\s{0,4}(?:"([^"\\]{0,80})"|([\w.+-]{1,40}))/y;
const LOGFMT_FIELD = /\s{0,8}([\w.@-]{1,40})=(?:"([^"\\]{0,80})"|([^\s"]{0,80})(?!\S))/y;

/** Digits are the 4th group: three are the signs between the numbers of a date. */
function isTime(re: RegExp, text: string, atMs: number): boolean {
  const m = re.exec(text);
  if (m === null) return false;
  const digits = m[4];
  if (digits === undefined) return true;
  const whole = digits.split('.', 1)[0] ?? digits;
  return Math.abs(Number(digits) * 10 ** (13 - whole.length) - atMs) <= DAY_MS;
}

/** `atMs`: the stored time of the line. */
export function hasOwnTime(line: string, atMs: number): boolean {
  const head = line.length > READ ? line.slice(0, READ) : line;
  if (isTime(START, head, atMs) || ACCESS.test(head)) return true;
  const open = /^\s{0,8}\{/.exec(head);
  const field = open === null ? LOGFMT_FIELD : JSON_FIELD;
  field.lastIndex = open?.[0].length ?? 0;
  for (let k = 0; k < FIELDS; k += 1) {
    const m = field.exec(head);
    if (m === null) break;
    if (NAME.test(m[1] ?? '') && isTime(VALUE, m[2] ?? m[3] ?? '', atMs)) return true;
  }
  return false;
}

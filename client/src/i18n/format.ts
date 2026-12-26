/**
 * Date and time formatting, locale en-GB (T08-027). The only module that creates `Intl` formatters;
 * they are cached per time zone.
 */
import type { ContextSearch, RefreshInterval } from '../state/contextSearch';
import { isAbsolute, resolveTimeString } from '../state/timeExpr';
import { t, type MessageId } from './t';

const LOCALE = 'en-GB';

type Kind = 'date' | 'time' | 'dayMonth' | 'hourMinute' | 'zoneShort' | 'zoneLong' | 'logTime';

const OPTIONS: Readonly<Record<Kind, Intl.DateTimeFormatOptions>> = {
  date: { day: 'numeric', month: 'short', year: 'numeric' },
  time: { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' },
  dayMonth: { day: 'numeric', month: 'short' },
  hourMinute: { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
  zoneShort: { timeZoneName: 'short' },
  zoneLong: { timeZoneName: 'longOffset' },
  logTime: {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
    hourCycle: 'h23',
  },
};

const cache = new Map<string, Intl.DateTimeFormat>();

function formatter(kind: Kind, timeZone: string): Intl.DateTimeFormat {
  const key = `${kind}|${timeZone}`;
  let f = cache.get(key);
  if (f === undefined) {
    f = new Intl.DateTimeFormat(LOCALE, { ...OPTIONS[kind], timeZone });
    cache.set(key, f);
  }
  return f;
}

function zonePart(kind: 'zoneShort' | 'zoneLong', tz: string, atMs: number): string {
  return (
    formatter(kind, tz)
      .formatToParts(atMs)
      .find((p) => p.type === 'timeZoneName')?.value ?? tz
  );
}

/** The browser's IANA time zone. */
export function browserTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function formatDate(ms: number, tz: string): string {
  return formatter('date', tz).format(ms);
}

export function formatTime(ms: number, tz: string): string {
  return formatter('time', tz).format(ms);
}

/** `12:41` on the day of `nowMs`, else with the day, and with the year when that is another. */
export function formatMoment(ms: number, nowMs: number, tz: string): string {
  const time = formatter('hourMinute', tz).format(ms);
  const day = formatDate(ms, tz);
  const today = formatDate(nowMs, tz);
  if (day === today) return time;
  const sameYear = day.slice(-4) === today.slice(-4);
  return `${sameYear ? formatter('dayMonth', tz).format(ms) : day} ${time}`;
}

export function formatRange(fromMs: number, toMs: number, tz: string): string {
  const fromDate = formatDate(fromMs, tz);
  const toDate = formatDate(toMs, tz);
  if (fromDate === toDate) {
    return `${fromDate}, ${formatTime(fromMs, tz)} – ${formatTime(toMs, tz)}`;
  }
  return `${fromDate}, ${formatTime(fromMs, tz)} – ${toDate}, ${formatTime(toMs, tz)}`;
}

/**
 * `12:00:00 – 14:00:00`: with both days when they differ, and both zones when those do (`01:00:00 BST –
 * 01:00:00 GMT`, the hour when the clock goes back).
 */
export function formatClockSpan(fromMs: number, toMs: number, tz: string): string {
  const days = formatDate(fromMs, tz) !== formatDate(toMs, tz);
  const zones = formatZoneShort(tz, fromMs) !== formatZoneShort(tz, toMs);
  const end = (ms: number): string =>
    `${days ? `${formatDate(ms, tz)}, ` : ''}${formatTime(ms, tz)}${zones ? ` ${formatZoneShort(tz, ms)}` : ''}`;
  return `${end(fromMs)} – ${end(toMs)}`;
}

export function formatRangeShort(fromMs: number, toMs: number, tz: string): string {
  const zone = zonePart('zoneShort', tz, toMs);
  const hm = (ms: number): string => formatter('hourMinute', tz).format(ms);
  if (formatDate(fromMs, tz) === formatDate(toMs, tz)) {
    return `${hm(fromMs)} – ${hm(toMs)} ${zone}`;
  }
  const dm = (ms: number): string => formatter('dayMonth', tz).format(ms);
  return `${dm(fromMs)} ${hm(fromMs)} – ${dm(toMs)} ${hm(toMs)} ${zone}`;
}

/** `2026-01-01 00:58:20.000` in `tz`, built from formatToParts (year-month-day
 *  hour:minute:second.fraction; plan #66 Part B §3.8). */
export function formatLogTime(ms: number, tz: string): string {
  const p: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const part of formatter('logTime', tz).formatToParts(ms)) p[part.type] = part.value;
  const v = (k: Intl.DateTimeFormatPartTypes): string => p[k] ?? '';
  return `${v('year')}-${v('month')}-${v('day')} ${v('hour')}:${v('minute')}:${v('second')}.${v('fractionalSecond')}`;
}

/** `13:41:20.000`: the time of day in `tz` to the millisecond (the Inspector, T25-004). */
export function formatClockMs(ms: number, tz: string): string {
  const p: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const part of formatter('logTime', tz).formatToParts(ms)) p[part.type] = part.value;
  const v = (k: Intl.DateTimeFormatPartTypes): string => p[k] ?? '';
  return `${v('hour')}:${v('minute')}:${v('second')}.${v('fractionalSecond')}`;
}

/** The zone's short name at `atMs`: `UTC`, `GMT`, `BST`, `GMT+1`. */
export function formatZoneShort(tz: string, atMs: number): string {
  return zonePart('zoneShort', tz, atMs);
}

/** 'Europe/London (GMT)', 'America/New_York (GMT-05:00)'; a zero offset is shown as plain GMT. */
export function formatZone(tz: string, atMs: number): string {
  const offset = zonePart('zoneLong', tz, atMs).replace(/^GMT[+-−]00:00$/, 'GMT');
  return `${tz} (${offset})`;
}

/**
 * The unit of a chart value (VL-012; the panel units of T22-016, #290): `none` is an SI-prefixed
 * number and `plain` a number with no prefix; `bytes` are IEC (`prefix` absent or `iec`) or SI;
 * `bits` SI or IEC; `perSecond` appends `/s` to every scale of bytes and bits.
 */
export type Unit =
  | { readonly kind: 'none' }
  | { readonly kind: 'plain' }
  | { readonly kind: 'time'; readonly base: 'ns' | 'us' | 'ms' | 's' }
  | { readonly kind: 'bytes'; readonly prefix?: 'iec' | 'si'; readonly perSecond?: true }
  | { readonly kind: 'bits'; readonly prefix: 'iec' | 'si'; readonly perSecond?: true }
  | { readonly kind: 'percent' }
  | { readonly kind: 'percentunit' }
  | { readonly kind: 'suffix'; readonly suffix: string };

/** Whether `u`'s scales are powers of 1024: IEC bytes (the default) and IEC bits. */
function iec(u: Extract<Unit, { kind: 'bytes' | 'bits' }>): boolean {
  return u.kind === 'bytes' ? u.prefix !== 'si' : u.prefix === 'iec';
}

/** The base of `u`'s value ticks (`valueTicks`): 1024 for IEC bytes and bits, else 1000. */
export function tickBase(u: Unit): 1000 | 1024 {
  return (u.kind === 'bytes' || u.kind === 'bits') && iec(u) ? 1024 : 1000;
}

const TIME_LABEL: Readonly<Record<'ns' | 'us' | 'ms' | 's', string>> = {
  ns: 'ns',
  us: 'µs',
  ms: 'ms',
  s: 's',
};

/**
 * The panel header's unit chip: the suffix; `s`, `ms`, `µs`, `ns`; `B`, `B/s`, `b`, `b/s`; `%`.
 * None for a plain or SI-prefixed number.
 */
export function unitLabel(u: Unit): string | null {
  switch (u.kind) {
    case 'suffix':
      return u.suffix;
    case 'time':
      return TIME_LABEL[u.base];
    case 'bytes':
      return u.perSecond === true ? 'B/s' : 'B';
    case 'bits':
      return u.perSecond === true ? 'b/s' : 'b';
    case 'percent':
    case 'percentunit':
      return '%';
    case 'none':
    case 'plain':
      return null;
  }
}

/** `x.toPrecision(d)` with the mantissa's trailing zeros dropped. */
function precision(x: number, d: number): string {
  const [mantissa = '', exponent] = x.toPrecision(d).split('e');
  const m = mantissa.includes('.') ? mantissa.replace(/0+$/, '').replace(/\.$/, '') : mantissa;
  return exponent === undefined ? m : `${m}e${exponent}`;
}

/**
 * `d` significant digits, trailing zeros dropped; at the default 3, the rounded integer from 100.
 */
function sig(x: number, d = 3): string {
  if (d === 3 && Math.abs(x) >= 100) return String(Math.round(x));
  return precision(x, d);
}

/**
 * A value's digits: `d` significant digits (`sig`), or exactly `fixed` fraction digits, trailing
 * zeros kept (`toFixed`, an axis's `decimals`, T27-006).
 */
type Digits = number | { readonly fixed: number };

/** `x` (≥ 0) in `d` digits. */
function digitsOf(x: number, d: Digits): string {
  return typeof d === 'number' ? sig(x, d) : x.toFixed(d.fixed);
}

interface Scale {
  /** Size of the unit in the base unit. */
  readonly size: number;
  readonly text: string;
}

/** The largest scale not above `abs`, carried to the next one while the digits reach its size. */
function scaled(abs: number, scales: readonly Scale[], space: string, d: Digits): string {
  let i = 0;
  while (i + 1 < scales.length && abs >= (scales[i + 1]?.size ?? Infinity)) i += 1;
  for (;;) {
    const s = scales[i];
    if (s === undefined) return digitsOf(abs, d);
    const digits = digitsOf(abs / s.size, d);
    const next = scales[i + 1];
    if (next !== undefined && Math.abs(Number(digits)) >= Math.round(next.size / s.size)) {
      i += 1;
      continue;
    }
    return s.text === '' ? digits : `${digits}${space}${s.text}`;
  }
}

const SI: readonly Scale[] = ['', 'k', 'M', 'G', 'T', 'P'].map((text, i) => ({
  size: 1000 ** i,
  text,
}));
/** The scales of `texts` at powers of `base`, each text followed by `tail`. */
const scalesOf = (texts: readonly string[], base: number, tail = ''): readonly Scale[] =>
  texts.map((text, i) => ({ size: base ** i, text: `${text}${tail}` }));
const IEC_BYTES = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
const SI_BYTES = ['B', 'kB', 'MB', 'GB', 'TB', 'PB'];
const SI_BITS = ['b', 'kb', 'Mb', 'Gb', 'Tb', 'Pb'];
const IEC_BITS = ['b', 'Kib', 'Mib', 'Gib', 'Tib', 'Pib'];
const IEC: readonly Scale[] = scalesOf(IEC_BYTES, 1024);
/** The data scales by kind, prefix and per second (built once: `formatValue` runs per label). */
const DATA: Readonly<Record<string, readonly Scale[]>> = {
  'bytes|iec|': IEC,
  'bytes|iec|/s': scalesOf(IEC_BYTES, 1024, '/s'),
  'bytes|si|': scalesOf(SI_BYTES, 1000),
  'bytes|si|/s': scalesOf(SI_BYTES, 1000, '/s'),
  'bits|si|': scalesOf(SI_BITS, 1000),
  'bits|si|/s': scalesOf(SI_BITS, 1000, '/s'),
  'bits|iec|': scalesOf(IEC_BITS, 1024),
  'bits|iec|/s': scalesOf(IEC_BITS, 1024, '/s'),
};

/** `/s` for a per-second data unit, else ''. */
const perSecond = (u: Extract<Unit, { kind: 'bytes' | 'bits' }>): string =>
  u.perSecond === true ? '/s' : '';

/** A data unit's base symbol and its per-second tail: `B`, `B/s`, `b`, `b/s`. */
const dataBase = (u: Extract<Unit, { kind: 'bytes' | 'bits' }>): string =>
  `${u.kind === 'bytes' ? 'B' : 'b'}${perSecond(u)}`;

function dataScales(u: Extract<Unit, { kind: 'bytes' | 'bits' }>): readonly Scale[] {
  return DATA[`${u.kind}|${iec(u) ? 'iec' : 'si'}|${perSecond(u)}`] ?? IEC;
}
const TIME: readonly Scale[] = [
  { size: 1e-9, text: 'ns' },
  { size: 1e-6, text: 'µs' },
  { size: 1e-3, text: 'ms' },
  { size: 1, text: 's' },
  { size: 60, text: 'min' },
  { size: 3_600, text: 'h' },
  { size: 86_400, text: 'd' },
];
const TIME_BASE: Readonly<Record<'ns' | 'us' | 'ms' | 's', number>> = {
  ns: 1e-9,
  us: 1e-6,
  ms: 1e-3,
  s: 1,
};

/** The base tail of `unit`'s out-of-range form: the unit of the converted value. */
function baseTail(unit: Unit): string {
  switch (unit.kind) {
    case 'none':
    case 'plain':
      return '';
    case 'suffix':
      return ` ${unit.suffix}`;
    case 'bytes':
    case 'bits':
      return ` ${dataBase(unit)}`;
    case 'percent':
    case 'percentunit':
      return ' %';
    case 'time':
      return ' s';
  }
}

/** A non-negative `v` converted to its base unit: ×100 for percentunit, seconds for time. */
function baseValue(v: number, unit: Unit): number {
  if (unit.kind === 'percentunit') return v * 100;
  if (unit.kind === 'time') return v * TIME_BASE[unit.base];
  return v;
}

/**
 * A value-axis tick label (T27-006, #408): `formatValue`, or with an axis's `decimals` (0–10)
 * exactly that many fraction digits after the unit's scaling (`1.2k`, `1.50`, `0.13 %`; half up on
 * the exact value, as `toFixed`; a zero time `0.00 s`). The engine's `dash_units::format_tick` is
 * the same.
 */
export function formatTick(v: number, unit: Unit, decimals: number | null): string {
  return decimals === null ? formatValue(v, unit) : formatValue(v, unit, { fixed: decimals });
}

/**
 * The labels of one axis's ticks (T27-006): `formatTick` with the axis's `decimals`, or with as few
 * more (up to 10) as tell every tick apart (#866: `0.05` between `0.0` and `0.1`; `-0.0` reads as
 * `0.0`), else in the unit's own digits when those do (`1e-11 cores`). The engine's `dash_units::tick_texts` is the same.
 */
export function tickTexts(
  ticks: readonly number[],
  unit: Unit,
  decimals: number | null,
): readonly string[] {
  const texts = (d: number | null): string[] => ticks.map((t) => formatTick(t, unit, d));
  if (decimals === null) return texts(null);
  for (let d = decimals; d <= 10; d++) {
    const out = texts(d);
    const zero = formatTick(0, unit, d);
    if (new Set(out.map((x) => (x === `-${zero}` ? zero : x))).size === out.length) return out;
  }
  const own = texts(null);
  return new Set(own).size === own.length ? own : texts(decimals);
}

/**
 * A chart value in its unit (VL-012, T08-027, T21-013, T22-016): `2.84 s`, `1.2k rps`, `38 %`,
 * `1.5 GiB`, `1.25 Gb/s`. SI prefixes for `none`, none for `plain`, IEC or SI scales for bytes and
 * bits (with `/s` per second), the largest time unit whose value is at least 1.
 * `digits` 3 (the default): three significant digits, or the rounded integer from 100; 4 to 17:
 * `toPrecision(digits)` at every magnitude. Trailing zeros are dropped. A converted value c ≥ 1e21
 * or 0 < c < 1e−12 is `toPrecision(digits)` in exponent form plus the base tail (`1e+21`,
 * `1e-13 s`, `1e+22 B`). `NaN` is `—`.
 */
export function formatValue(v: number, unit: Unit, digits: Digits = 3): string {
  if (Number.isNaN(v)) return '—';
  if (v === Infinity) return '+Inf';
  if (v === -Infinity) return '-Inf';
  if (v < 0) return `-${formatValue(-v, unit, digits)}`;
  const c = baseValue(v, unit);
  if (c !== 0 && (c >= 1e21 || c < 1e-12)) {
    return `${precision(c, typeof digits === 'number' ? digits : 3)}${baseTail(unit)}`;
  }
  const d = digits;
  const n = (x: number): string => digitsOf(x, d);
  switch (unit.kind) {
    case 'none':
      return v < 1 ? n(v) : scaled(v, SI, '', d);
    case 'plain':
      return n(v);
    case 'suffix':
      return `${v < 1 ? n(v) : scaled(v, SI, '', d)} ${unit.suffix}`;
    case 'bytes':
    case 'bits':
      return v < 1 ? `${n(v)} ${dataBase(unit)}` : scaled(v, dataScales(unit), ' ', d);
    case 'percent':
      return `${n(v)} %`;
    case 'percentunit':
      return `${n(v * 100)} %`;
    case 'time': {
      const seconds = v * TIME_BASE[unit.base];
      // Zero has no scale: `0 s`, with fixed digits `0.00 s` (T27-006, T28-003, #421).
      if (seconds === 0) return typeof d === 'number' ? '0 s' : `${(0).toFixed(d.fixed)} s`;
      return scaled(seconds, TIME, ' ', d);
    }
  }
}

/** SI prefixes of `formatCompact`, by power of 1000. */
const PREFIX: Readonly<Record<number, string>> = {
  [-4]: 'p',
  [-3]: 'n',
  [-2]: 'µ',
  [-1]: 'm',
  0: '',
  1: 'k',
  2: 'M',
  3: 'G',
  4: 'T',
  5: 'P',
  6: 'E',
};
const PREFIX_MIN = -4;
const PREFIX_MAX = 6;

/** The compact magnitude and tail of a non-negative `v` in `unit`. */
function compactParts(v: number, unit: Unit): { n: number; tail: string } {
  switch (unit.kind) {
    case 'none':
    case 'plain':
      return { n: v, tail: '' };
    case 'suffix':
      return { n: v, tail: ` ${unit.suffix}` };
    case 'percent':
      return { n: v, tail: ' %' };
    case 'percentunit':
      return { n: v * 100, tail: ' %' };
    case 'bytes':
    case 'bits':
      return { n: v, tail: ` ${dataBase(unit)}` };
    case 'time':
      return { n: v * TIME_BASE[unit.base], tail: ' s' };
  }
}

/**
 * A value in at most four significant characters, an SI prefix and the unit's tail (T02-011, the
 * labels of a held value band, #93). Never truncates: the sign is kept and the value is |v| to
 * three significant digits. Bytes and bits use SI prefixes (exact in value) with their tail (`B`,
 * `B/s`, `b`, `b/s`); a plain number its SI prefix and no tail; time is in seconds. Outside
 * 1e-12 ≤ |v| < 1e21 (in the converted unit) it falls back to the plain three-digit form.
 */
export function formatCompact(v: number, unit: Unit): string {
  if (Number.isNaN(v) || v === Infinity || v === -Infinity) return formatValue(v, unit);
  if (v < 0) return `-${formatCompact(-v, unit)}`;
  const { n, tail } = compactParts(v, unit);
  if (n === 0) return `0${tail}`;
  let e = Math.min(PREFIX_MAX, Math.max(PREFIX_MIN, Math.floor(Math.log10(n) / 3)));
  let m = n / 1000 ** e;
  // One fix-up for `log10` rounding at a power of 1000.
  if (m >= 1000 && e < PREFIX_MAX) {
    e += 1;
    m /= 1000;
  } else if (m < 1 && e > PREFIX_MIN) {
    e -= 1;
    m *= 1000;
  }
  if (m < 1 || m >= 1000) return `${sig(n)}${tail}`;
  let d = sig(m);
  if (d === '1000' && e < PREFIX_MAX) {
    e += 1;
    d = '1';
  }
  return `${d}${PREFIX[e] ?? ''}${tail}`;
}

/** The widest compact labels of `unit`: `-88.8${p}${tail}` for each prefix p (11 strings). */
export function compactSamples(unit: Unit): readonly string[] {
  const { tail } = compactParts(1, unit);
  const out: string[] = [];
  for (let e = PREFIX_MIN; e <= PREFIX_MAX; e++) out.push(`-88.8${PREFIX[e] ?? ''}${tail}`);
  return out;
}

/** `14:05` in `tz`. */
export function formatHourMinute(ms: number, tz: string): string {
  return formatter('hourMinute', tz).format(ms);
}

/** `19 Nov` in `tz`. */
export function formatDayMonth(ms: number, tz: string): string {
  return formatter('dayMonth', tz).format(ms);
}

export const QUICK_RANGES = [
  '5m',
  '15m',
  '30m',
  '1h',
  '3h',
  '6h',
  '12h',
  '24h',
  '2d',
  '7d',
  '30d',
] as const;
export type QuickRange = (typeof QUICK_RANGES)[number];

const QUICK_LABELS: Readonly<Record<QuickRange, MessageId>> = {
  '5m': 'time.quick.5m',
  '15m': 'time.quick.15m',
  '30m': 'time.quick.30m',
  '1h': 'time.quick.1h',
  '3h': 'time.quick.3h',
  '6h': 'time.quick.6h',
  '12h': 'time.quick.12h',
  '24h': 'time.quick.24h',
  '2d': 'time.quick.2d',
  '7d': 'time.quick.7d',
  '30d': 'time.quick.30d',
};

export function quickRangeLabel(q: QuickRange): string {
  return t(QUICK_LABELS[q]);
}

/** The quick range `s` is, if any (`from = now-<x>`, `to = now`). */
export function quickRangeOf(s: ContextSearch): QuickRange | null {
  if (s.to !== 'now' || !s.from.startsWith('now-')) return null;
  const x = s.from.slice(4);
  return (QUICK_RANGES as readonly string[]).includes(x) ? (x as QuickRange) : null;
}

export function describeRange(s: ContextSearch, nowMs: number, tz: string): string {
  const q = quickRangeOf(s);
  if (q !== null) return quickRangeLabel(q);
  if (isAbsolute(s.from) && isAbsolute(s.to)) {
    return formatRange(
      resolveTimeString(s.from, nowMs, tz),
      resolveTimeString(s.to, nowMs, tz),
      tz,
    );
  }
  // From a time until now: what an alert that still runs is shown in (#792).
  const from =
    isAbsolute(s.from) && s.to === 'now'
      ? formatMoment(resolveTimeString(s.from, nowMs, tz), nowMs, tz)
      : s.from;
  return t('time.rangeRaw', { from, to: s.to });
}

const REFRESH_LABELS: Readonly<Record<RefreshInterval, MessageId>> = {
  off: 'refresh.off',
  '10s': 'refresh.10s',
  '30s': 'refresh.30s',
  '1m': 'refresh.1m',
  '5m': 'refresh.5m',
  '15m': 'refresh.15m',
};

/** `Off`, `10s`, … for menus and accessible names. */
export function refreshLabel(r: RefreshInterval): string {
  return t(REFRESH_LABELS[r]);
}

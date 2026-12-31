/** Times as the fields of a function write and show them. */
import { fromAbsolute, parseDateTime, toZoned } from '@internationalized/date';
import { NUMBER, SHIFT, WINDOW } from '../../../../editor/lang/promql/args';
import { ts } from '../../../../i18n/messages.promSteps';
import type { Option } from './fields';

const AUTO = '$__rate_interval';
/** The time macros, which the server fills in. */
export const isAuto = (w: string): boolean => w === AUTO || w === '$__interval';
export const timeWords = (w: string): string => (isAuto(w) ? ts('auto') : w);

const TIMES = ['1m', '5m', '15m', '30m', '1h', '6h', '1d'];
const LONG = ['1h', '1d', '7d', '30d'];
const options = (all: readonly string[]): readonly Option[] => all.map((id) => ({ id, text: id }));
/** A window; those of a rate can be as long as the step needs. */
export const windows = (isRate: boolean): readonly Option[] => [
  ...(isRate ? [{ id: AUTO, text: ts('auto') }] : []),
  ...options(TIMES),
];
export const shifts = options(LONG);
export const steps: readonly Option[] = [
  { id: '', text: ts('every_auto') },
  ...options(['1m', '5m', '15m', '1h']),
];
export const aheads = options(['1h', '4h', '1d', '7d']);

const bad =
  (rule: RegExp) =>
  (text: string): string | null => {
    if (rule.test(text)) return null;
    if (!/^-?(?:\d+(?:ms|[smhdwy]))+$/.test(text)) return ts('own.bad.time');
    return ts(/[1-9]/.test(text) ? 'own.order.time' : 'own.zero.time');
  };
export const badTime = bad(WINDOW);
/** How far back: no macro, since the database takes none there. */
export const badShift = bad(SHIFT);
export const badNumber = (text: string): string | null =>
  NUMBER.test(text) ? null : ts('bad.number');
export const badLabel = (text: string): string | null =>
  /^[A-Za-z_]\w*$/.test(text) ? null : ts('bad.label');

const SECONDS: Readonly<Record<string, number>> = {
  ms: 0.001,
  s: 1,
  m: 60,
  h: 3600,
  d: 86_400,
  w: 604_800,
  y: 31_536_000,
};
/** `4h` as `14400`. */
export const secondsOf = (time: string): string =>
  String(
    [...time.matchAll(/(\d+)(ms|[smhdwy])/g)].reduce(
      (sum, [, n, unit = '']) => sum + Number(n) * (SECONDS[unit] ?? 0),
      0,
    ),
  );
/** `14400` as `4h`, when it is a round time. */
export function timeOf(seconds: string): string {
  const n = Number(seconds);
  for (const unit of ['w', 'd', 'h', 'm', 's']) {
    const size = SECONDS[unit] ?? 1;
    if (n >= size && Number.isInteger(n / size)) return `${String(n / size)}${unit}`;
  }
  return seconds;
}

/** A moment as somebody writes it, in the time zone of the page; seconds since 1970 for the text. */
export function momentOf(text: string, timeZone: string): string | null {
  if (/^\d{9,11}(?:\.\d+)?$/.test(text)) return text;
  try {
    const at = parseDateTime(text.trim().replace(/\s+/, 'T'));
    return String(Math.floor(toZoned(at, timeZone).toDate().getTime() / 1000));
  } catch {
    return null;
  }
}
export function momentWords(seconds: string, timeZone: string): string {
  const n = Number(seconds);
  if (!Number.isFinite(n) || Math.abs(n) > 1e11) return seconds;
  return fromAbsolute(n * 1000, timeZone)
    .toString()
    .slice(0, 16)
    .replace('T', ' ');
}

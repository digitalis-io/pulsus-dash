/**
 * A source unit as a panel's unit (#888; T28 §4.3). The catalogue has the units that scale (bytes, bits, times,
 * rates, percent); any other is a suffix, which leaves the number alone.
 */
import { isUnitSuffix, MAX_UNIT_SUFFIX, type PanelUnit, type UnitId } from '../vis/units';
import type { NoteCode } from './report';

export interface UnitResult {
  readonly unit?: PanelUnit;
  readonly note?: { readonly code: NoteCode; readonly args: Readonly<Record<string, string>> };
}

const IDS: Readonly<Record<string, UnitId>> = {
  none: 'none',
  short: 'count',
  locale: 'none',
  percent: 'percent',
  percentunit: 'percentUnit',
  bytes: 'bytes',
  decbytes: 'bytesSI',
  bits: 'bitsIEC',
  decbits: 'bits',
  s: 'seconds',
  ms: 'milliseconds',
  µs: 'microseconds',
  μs: 'microseconds',
  ns: 'nanoseconds',
  dtdurations: 'seconds',
  dtdurationms: 'milliseconds',
  reqps: 'reqPerSecond',
  ops: 'perSecond',
  rps: 'perSecond',
  binBps: 'bytesPerSecond',
  Bps: 'bytesSIPerSecond',
  binbps: 'bitsIECPerSecond',
  bps: 'bitsPerSecond',
};

/** Units without a scale of their own here: what is written after the number. */
const SUFFIXES: Readonly<Record<string, string>> = {
  pps: 'p/s',
  iops: 'io/s',
  cps: 'c/s',
  rops: 'rd/s',
  wps: 'wr/s',
  mps: 'msg/s',
  recps: 'rec/s',
  rowsps: 'rows/s',
  opm: 'ops/min',
  rpm: 'r/min',
  reqpm: 'req/min',
  cpm: 'c/min',
  hertz: 'Hz',
  rotrpm: 'rpm',
  celsius: '°C',
  fahrenheit: '°F',
  kelvin: 'K',
  humidity: '%H',
  watt: 'W',
  kwatt: 'kW',
  joule: 'J',
  volt: 'V',
  amp: 'A',
  m: 'min',
  h: 'h',
  d: 'd',
  kbytes: 'KiB',
  mbytes: 'MiB',
  gbytes: 'GiB',
  tbytes: 'TiB',
  deckbytes: 'kB',
  decmbytes: 'MB',
  decgbytes: 'GB',
  dectbytes: 'TB',
  KBs: 'kB/s',
  MBs: 'MB/s',
  GBs: 'GB/s',
  KiBs: 'KiB/s',
  MiBs: 'MiB/s',
  GiBs: 'GiB/s',
  Kbits: 'kb/s',
  Mbits: 'Mb/s',
  Gbits: 'Gb/s',
  currencyUSD: '$',
  currencyEUR: '€',
  currencyGBP: '£',
};
/** Those of `SUFFIXES` that the source writes before the number. */
const PREFIXED = new Set(['currencyUSD', 'currencyEUR', 'currencyGBP']);

const custom = (suffix: string): PanelUnit => ({ id: 'custom', suffix });
const said = (code: NoteCode, unit: string, shown: string): NonNullable<UnitResult['note']> => ({
  code,
  args: { unit, shown },
});

/** The panel's unit for the source's `id`; no unit for ''. */
export function importUnit(id: string): UnitResult {
  if (id === '') return {};
  const known = Object.hasOwn(IDS, id) ? IDS[id] : undefined;
  if (known !== undefined) return { unit: { id: known } };
  const suffix = Object.hasOwn(SUFFIXES, id) ? SUFFIXES[id] : undefined;
  if (suffix !== undefined) {
    const note = PREFIXED.has(id) ? said('unit', id, suffix) : undefined;
    return { unit: custom(suffix), ...(note === undefined ? {} : { note }) };
  }
  // A time as a date or as an age: only the raw number is left of it.
  if (id.startsWith('dateTime') || id.startsWith('time:')) {
    return { unit: { id: 'none' }, note: said('unitTime', id, '') };
  }
  const own = /^(suffix|prefix|si|count|bool):?(.*)$/s.exec(id);
  if (own !== null && (own[1] === 'suffix' || own[1] === 'prefix')) {
    const s = (own[2] ?? '').trim();
    if (isUnitSuffix(s)) {
      return { unit: custom(s), ...(own[1] === 'prefix' ? { note: said('unit', id, s) } : {}) };
    }
  }
  const bare = id.replace(/^(suffix|prefix):/, '').replace(/[\p{White_Space}\p{Cc}]+/gu, '');
  const cut = Array.from(bare).slice(0, MAX_UNIT_SUFFIX).join('');
  if (!isUnitSuffix(cut)) return { unit: { id: 'none' }, note: said('unit', id, '') };
  return { unit: custom(cut), note: said('unit', id, cut) };
}

/** The forms of a date that read as ours does, or by the reader's own settings. */
const PLAIN_DATES = new Set(['dateTimeAsIso', 'dateTimeAsIsoNoDateIfToday', 'dateTimeAsSystem']);

/**
 * A table column's unit (board spec v36): as `importUnit`, but a date is one. The source counts it in
 * milliseconds. `form`: it is written another way there. An age has no unit here, and is said as before.
 */
export function importColumnUnit(id: string): UnitResult & { readonly form?: string } {
  const date =
    id.startsWith('time:') || (id.startsWith('dateTime') && !id.startsWith('dateTimeFrom'));
  if (!date) return importUnit(id);
  return { unit: { id: 'dateTime' }, ...(PLAIN_DATES.has(id) ? {} : { form: id }) };
}

/** 0 to this is what a percent unit spans. */
export function percentSpan(id: string): number | null {
  return id === 'percent' ? 100 : id === 'percentunit' ? 1 : null;
}

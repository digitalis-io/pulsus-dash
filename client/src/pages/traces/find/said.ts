/** Words of the find page that several of its parts say. */
import type { TraceValue } from '../../../api/traces';
import { isApiError } from '../../../api/types';
import { errorView } from '../../../explore/statusText';
import { formatDate, formatHourMinute, formatMoment } from '../../../i18n/format';
import { count, tf, type FindTracesMessageId } from '../../../i18n/messages.tracesFind';
import { chipsOf, valueWords } from '../../../traces/query/chips';
import type { Reading } from '../../../traces/query/read';
import { took } from '../../../traces/draw/took';
import { NumbersOnly } from './useFind';

/** Reasons of the server that have words here. */
const REASONS: Readonly<Record<string, FindTracesMessageId | undefined>> = {
  'traces.two_steps': 'refused.twoSteps',
  'traces.by_hand': 'refused.byHand',
  'traces.filters_open': 'refused.filtersOpen',
};

/** Why something couldn't be read; the server's reasons about traces have words of their own. */
export function errorWords(e: unknown): string {
  if (e instanceof NumbersOnly) return tf('no.numbers');
  if (isApiError(e))
    for (const { messageKey } of e.fields) {
      const id = REASONS[messageKey];
      if (id !== undefined) return tf(id);
    }
  return errorView(e, [])?.text ?? '';
}

/** "1,801 requests", or steps. */
export const amount = (n: number, ofRequests: boolean): string => {
  const what = ofRequests ? 'requests' : 'steps';
  return tf(n === 1 ? `n.${what}.one` : `n.${what}`, { n: count(n) });
};

/** A value in a list, where nothing stands around it. */
export const nameOf = (v: TraceValue | null, by: string): string =>
  v === null
    ? tf('list.without', { by })
    : v.value === ''
      ? tf('list.empty')
      : v.type === 'string'
        ? v.value
        : valueWords(v);

export const between = (min: number, max: number): string =>
  min <= 0
    ? tf('pic.sel.under', { to: took(max) })
    : tf('pic.sel', { from: took(min), to: took(max) });

/** "14:10 to 14:30", with the day where it isn't today. */
export function timeBetween(from: number, to: number, now: number, zone: string): string {
  const [a, b] = [from, to].map((ms) => formatMoment(ms, now, zone));
  const time = formatHourMinute(to, zone);
  // The day once, when it is the same one.
  const isOne = formatDate(from, zone) === formatDate(to, zone);
  return tf('pic.sel', { from: a ?? '', to: isOne ? time : (b ?? '') });
}

/** 0.4 and 31, never a rounded 0 or 100 that isn't one. */
export function percent(share: number): string {
  const n = share * 100;
  if (n > 0 && n < 0.1) return '<0.1';
  if (n < 100 && n > 99.9) return '>99.9';
  return n >= 10 || n === 0 ? String(Math.floor(n + 1e-9)) : n.toFixed(1).replace(/\.0$/, '');
}

/** So many in a second, or in a minute or an hour where that is less than one. */
export function rate(n: number, seconds: number): string {
  const each = n / Math.max(1, seconds);
  const digits = (x: number): string =>
    x >= 10 ? count(Math.round(x)) : x.toFixed(1).replace(/\.0$/, '');
  if (each >= 0.95) return tf('row.rate', { n: digits(each) });
  if (each * 60 >= 0.95) return tf('row.rateMin', { n: digits(each * 60) });
  return tf('row.rateHour', { n: digits(each * 3600) });
}

/** "Not all could be counted: …", or what there is to know besides; blank: nothing. */
export function notesWords(cut: string, isCut: boolean, notes: readonly string[]): string {
  const all = notes.join('; ');
  if (!isCut) return all === '' ? '' : `${all.charAt(0).toUpperCase()}${all.slice(1)}.`;
  return all === '' ? `${cut}.` : `${cut}: ${all}.`;
}

/** Conditions of the first `{ … }` in words, by their places. */
export function leftWords(r: Reading, places: readonly number[]): readonly string[] {
  const chips = chipsOf(r).steps[0] ?? [];
  return places.flatMap((at) => {
    const c = chips[at];
    if (c === undefined) return [];
    return c.condition === null ? tf('chip.hand', { text: r.text.slice(c.from, c.to) }) : c.words;
  });
}

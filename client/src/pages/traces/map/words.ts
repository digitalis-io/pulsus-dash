/** What the map says: names, numbers and sentences, from the kinds and numbers of `boxes.ts` and `said.ts`. */
import type { TraceAttribute, TraceValue } from '../../../api/traces';
import { count, tm, type MapMessageId } from '../../../i18n/messages.tracesMap';
import { took } from '../../../traces/draw/took';
import { valueWords } from '../../../traces/query/chips';
import { attributeWords } from '../one/words';
import { troublesOf, worstOf, type MapBox, type MapLine, type Trouble } from './boxes';
import type { Column } from './layout';
import type { Said } from './said';

const valueName = (v: TraceValue): string =>
  v.value === '' ? tm('name.empty') : v.type === 'string' ? v.value : valueWords(v);

export const columnWords = ({ tier, andMore }: Pick<Column, 'tier' | 'andMore'>): string =>
  tier === null
    ? tm('col.none')
    : andMore
      ? tm('col.more', { n: tier })
      : tier === 0
        ? tm('col.0')
        : tier === 1
          ? tm('col.1')
          : tm('col.n', { n: tier });

/** `by`: the attribute of the map. */
export function nameOf(b: MapBox, by: TraceAttribute): string {
  const j = b.joined;
  if (j !== null)
    switch (j.t) {
      case 'value':
        return j.value === null
          ? tm('name.none', { by: attributeWords(j.by) })
          : valueName(j.value);
      case 'tier':
        return columnWords({ tier: j.tier, andMore: false });
      default:
        return tm(`name.${j.t}`);
    }
  if (b.value !== null) return valueName(b.value);
  return b.recorded ? tm('name.none', { by: attributeWords(by) }) : tm('name.unnamed');
}

/** 0.4 and 31, never a rounded 0 or 100 that isn't one. */
export function percent(share: number): string {
  const n = share * 100;
  if (n > 0 && n < 0.1) return '<0.1';
  if (n < 100 - 1e-6 && n > 99.9) return '>99.9';
  return n >= 10 || n === 0 ? String(Math.floor(n + 1e-9)) : n.toFixed(1).replace(/\.0$/, '');
}

const digits = (x: number): string =>
  x >= 10 ? count(Math.round(x)) : x.toFixed(1).replace(/\.0$/, '');

/** So many in a second, or in a minute or an hour where that is less than one. */
export function rateWords(a: number | null): string {
  if (a === null) return tm('rate.none');
  if (a >= 0.95 || a === 0) return tm('rate.s', { n: digits(a) });
  if (a * 60 >= 0.95) return tm('rate.min', { n: digits(a * 60) });
  const h = a * 3600;
  return tm('rate.h', { n: h < 0.1 ? '<0.1' : digits(h) });
}

export const timesWords = (x: number): string => (x >= 10 ? count(Math.round(x)) : digits(x));

function troubleWords(b: MapBox, t: Trouble): string {
  switch (t) {
    case 'failed':
    case 'few':
      return tm('box.failed', { n: percent(b.failed) });
    case 'slow':
      return tm('box.times', { n: timesWords(b.times ?? 0) });
    case 'untold':
    case 'maybe':
      return tm('box.untold', { n: percent(b.untold?.most ?? 0) });
    case 'seen':
      return tm('box.seen', { n: percent(b.seen?.share ?? 0) });
  }
}

const some = (n: number, one: MapMessageId, more: MapMessageId): string[] =>
  n === 0 ? [] : [n === 1 ? tm(one) : tm(more, { n: count(n) })];

/** All that is wrong with it but `known`, what weighs most first; a failure is told also when it is no reason for a look. */
export function stateParts(b: MapBox, known: readonly Trouble[] = []): readonly string[] {
  if (b.gone) return [tm('box.gone')];
  if (b.of.length === 0)
    return troublesOf(b)
      .filter((t) => !known.includes(t))
      .map((t) => troubleWords(b, t));
  const worst = b.of.map(worstOf);
  const n = b.of.filter((x) => x.look !== null).length;
  const few = worst.filter((t) => t === 'few' || t === 'seen').length;
  const maybe = worst.filter((t) => t === 'maybe').length;
  return [
    ...some(n, 'box.look.one', 'box.look'),
    ...some(few, 'box.few.one', 'box.few'),
    ...some(maybe, 'box.maybe.one', 'box.maybe'),
  ];
}
export const stateWords = (b: MapBox): string => stateParts(b).join(', ');

/** Under the name: what is wrong, and how often. The first stays where there is no room for both. */
export function subParts(b: MapBox): readonly string[] {
  const state = stateParts(b);
  if (b.gone) return state;
  const many = b.of.length > 0 ? `${tm('box.some', { n: count(b.of.length) })}, ` : '';
  return [...state, `${many}${rateWords(b.rate)}`];
}
export const subWords = (b: MapBox): string => subParts(b).join(', ');

function lookWords(s: Extract<Said, { t: 'look' }>, who: string, by: TraceAttribute): string {
  const { box } = s;
  const n = percent(box.failed);
  if (box.look === 'slow')
    return tm('said.slow', { who, ns: took(box.p95 ?? 0), n: timesWords(box.times ?? 0) });
  if (box.look === 'untold') return tm('said.untold', { who, n: percent(box.untold?.most ?? 0) });
  if (box.recorded || box.value !== null) return tm('said.failed', { who, n });
  if (s.maybe.length === 0) return tm('said.unnamed', { n });
  return tm('said.unnamed.to', { n, who: anyOf(s.maybe.map((b) => nameOf(b, by))) });
}

const OR = 3;
/** "a, b or c", the rest as a number. */
function anyOf(names: readonly string[]): string {
  const shown =
    names.length <= OR
      ? names
      : [...names.slice(0, OR - 1), tm('said.others', { n: count(names.length - OR + 1) })];
  const last = shown.at(-1) ?? '';
  return shown.length < 2 ? last : tm('said.or', { a: shown.slice(0, -1).join(', '), b: last });
}

export function saidWords(s: Said, by: TraceAttribute): string {
  if (s.t === 'nothing') {
    const [but] = [
      ...some(s.few, 'said.few.one', 'said.few'),
      ...some(s.lines, 'said.few.calls.one', 'said.few.calls'),
      ...some(s.maybe, 'said.maybe.one', 'said.maybe'),
    ];
    return but ?? tm('said.nothing');
  }
  if (s.t === 'seen') {
    const first = tm('said.seen', { who: nameOf(s.box, by), n: percent(s.box.seen?.share ?? 0) });
    return [first, ...some(s.more, 'said.seen.more.one', 'said.seen.more')].join(' ');
  }
  if (s.t === 'calls') {
    const [a, b, n] = [nameOf(s.from, by), nameOf(s.to, by), percent(s.line.failed)];
    const first =
      s.from === s.to
        ? tm('said.calls.own', { n, a })
        : tm(s.to.seen === null ? 'said.calls' : 'said.calls.seen', { n, a, b });
    if (s.more === 0) return first;
    const more =
      s.more === 1 ? tm('said.calls.more.one') : tm('said.calls.more', { n: count(s.more) });
    return `${first} ${more}`;
  }
  const { box } = s;
  const who = nameOf(box, by);
  const first = lookWords(s, who, by);
  const [a, b, c] = s.waits.map((w) => nameOf(w, by));
  const waits =
    a === undefined
      ? []
      : b === undefined
        ? [tm('said.wait.1', { a })]
        : c === undefined
          ? [tm('said.wait.2', { a, b })]
          : [tm('said.wait.3', { a, b, c })];
  const more =
    s.more === 0
      ? []
      : s.more === 1
        ? [tm('said.more.one')]
        : [tm('said.more', { n: count(s.more) })];
  const lost =
    s.lost === null
      ? []
      : [tm('said.seen', { who: nameOf(s.lost, by), n: percent(s.lost.seen?.share ?? 0) })];
  return [first, ...waits, ...lost, ...more].join(' ');
}

/** Whether the caller waited, for a row; blank where it isn't known. */
export function waitWords(l: MapLine): string {
  if (l.waited === null) return '';
  if (l.waited === 0) return tm('facts.sent');
  return l.waited > 0.995 ? tm('facts.waits') : tm('facts.waits.some', { n: percent(l.waited) });
}

const TOLD = 5;
/** "a, b and 3 more". */
export function listWords(names: readonly string[]): string {
  if (names.length === 0) return tm('say.nobody');
  if (names.length <= TOLD) return names.join(', ');
  return tm('say.more', {
    names: names.slice(0, TOLD).join(', '),
    n: count(names.length - TOLD),
  });
}

/** At least so many names, of so many of all, have it, or it is left where it is. */
const SHARED = { names: 4, of: 0.75, letters: 3 };

/** It is called what the data calls it. */
export const hasOwnName = (b: MapBox): boolean => b.value !== null || b.joined?.t === 'value';

/** The beginning that nearly all names have in common, up to a mark such as "-": there is no room for it in each box. */
export function sharedStart(names: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const name of names)
    for (const m of name.matchAll(/[-_./:]/g)) {
      const start = name.slice(0, m.index + 1);
      if (start.length < name.length) counts.set(start, (counts.get(start) ?? 0) + 1);
    }
  const least = Math.max(SHARED.names, names.length * SHARED.of);
  let best = '';
  for (const [start, n] of counts)
    if (n >= least && start.length >= SHARED.letters && start.length > best.length) best = start;
  return best;
}

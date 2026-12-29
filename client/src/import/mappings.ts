/**
 * A source's value mappings as a field's (#423; T28-005, T28-009, T28 §4.3): what each takes, its text and its colour, and
 * the steps of thresholds that ours can't say as ranges. Pure.
 *
 * In both the first mapping that takes a value counts, whole. So one that has no place here never lets a later one have
 * its values: that could show as healthy what the source has in red. **No value looks healthier here than in the
 * source, and what is lost is named.**
 */
import type { DataVisKind, FieldMapping } from '../api/types';
import { COLOUR_TOKENS, MAX_FIELD_NAME, type ColourToken } from '../boards/fields';
import { normaliseName } from '../vis/fields';
import { lookOf } from '../vis/mappedLooks';
import { compileRegex, fullMatch } from '../vis/regexVm';
import { SEVERITY, stateOf, type Thresholds } from '../vis/thresholds';
import { MAX_MAPPING_TEXT, MAX_MAPPINGS } from '../vis/valueMappings';
import { mappedTokens, nearColour } from './colours';
import { at, isRec, line, list, number, own, rec, text } from './json';
import { anchored, portable, whole } from './regex';
import type { NoteCode } from './report';
import { colourState, isTrouble, type ColourStep } from './thresholds';

type Match = FieldMapping['match'];

/** The largest number of a mapping (T28-003). */
const LIMIT = 1e15;

/** One mapping of the source that has a place here. */
export interface Entry {
  readonly match: Match;
  readonly text?: string;
  /** Its colour in the source; '' for none. */
  readonly colour: string;
  /** Its colour has no hue: the source shows the value in white, grey or black. */
  readonly pale?: boolean;
  /** The number that an old mapping's text begins with. */
  readonly said?: number;
  /** Releases of the source differ about it: a worse state by thresholds goes before its own. */
  readonly least?: boolean;
  /** No mapping of the file: its values had a colour by one that is lost, so thresholds must not call them healthy. */
  readonly gap?: boolean;
  /** Of such a one: it is thresholds that are lost, which colour a value under a mapping without a colour too. */
  readonly steps?: boolean;
}

/** What an open end of a range is: open since release 12 of the source, 0 before; `unsure` where both may show the file. */
export type Ends = 'open' | 'unsure';
/**
 * By the schema of a file, null where it doesn't say. A schema tells which release saved the file last, not which one shows
 * it: one from 12 on reads an older file as open. Only 42 and later is surely of those.
 */
export const endsOf = (schema: number | null): Ends =>
  schema !== null && schema >= 42 ? 'open' : 'unsure';

/** A source's list for one kind of column. */
export interface MappingList {
  readonly entries: readonly Entry[];
  /** Those that have no place here, or are not the same. */
  readonly lost: readonly string[];
  /** Whether one that has no place gives a colour. */
  readonly lostColour: boolean;
  /** What of them isn't drawn. */
  readonly look: readonly string[];
  /** What labels show in the source and not here. */
  readonly labels: readonly string[];
  /** Those that releases of the source read otherwise. */
  readonly unsure: readonly string[];
}
export const NO_MAPPINGS: MappingList = {
  entries: [],
  lost: [],
  lostColour: false,
  look: [],
  labels: [],
  unsure: [],
};

/** What a mapping shows. */
interface Result {
  readonly text: string | null;
  readonly colour: string;
  readonly icon: boolean;
  readonly old: boolean;
}
type Item = { readonly shows: Result } & (
  | { readonly kind: 'value'; readonly key: string }
  | { readonly kind: 'range'; readonly from: unknown; readonly to: unknown }
  | { readonly kind: 'regex'; readonly pattern: string }
  | { readonly kind: 'special'; readonly match: string }
  | { readonly kind: 'other' }
);

const NULLS = ['null', 'null+nan'];
const SPECIALS = ['nan', 'empty', 'true', 'false'];
const resultOf = (r: unknown, old = false): Result => {
  const said = own(r, 'text');
  return {
    text: typeof said === 'string' ? said : null,
    colour: old ? '' : text(r, 'color').trim(),
    icon: text(r, 'icon') !== '',
    old,
  };
};
const isOldNull = (m: unknown): boolean =>
  own(m, 'type') === 2
    ? own(m, 'from') === 'null' || own(m, 'to') === 'null'
    : own(m, 'value') === 'null';

/** The mappings of a list, one by one, without those of no value. */
function itemsOf(xs: readonly unknown[], coloured = true): Item[] {
  const all = xs.flatMap((m): Item[] => {
    if (!isRec(m) || Object.keys(m).length === 0) return [];
    const o = own(m, 'options');
    const shows = resultOf(at(o, 'result'));
    switch (own(m, 'type')) {
      case 'value':
        return Object.entries(rec(m, 'options')).flatMap(([key, r]) =>
          key === 'null' ? [] : [{ kind: 'value', key, shows: resultOf(r) }],
        );
      case 'range':
        return [{ kind: 'range', from: at(o, 'from'), to: at(o, 'to'), shows }];
      case 'regex':
        return [{ kind: 'regex', pattern: text(o, 'pattern'), shows }];
      case 'special': {
        const match = text(o, 'match');
        if (NULLS.includes(match)) return [];
        return SPECIALS.includes(match)
          ? [{ kind: 'special', match, shows }]
          : [{ kind: 'other', shows }];
      }
      default: {
        // The first forms: `value` or `from` and `to` beside `text`, with 1 and 2 as types or none.
        if (isOldNull(m)) return [];
        if (text(m, 'type') !== '') return [{ kind: 'other', shows }];
        const old = resultOf(m, true);
        const value = own(m, 'value');
        const type = own(m, 'type');
        if (type === 2 || (type !== 1 && value == null && own(m, 'from') !== undefined))
          return [{ kind: 'range', from: own(m, 'from'), to: own(m, 'to'), shows: old }];
        if (typeof value === 'string' || typeof value === 'number')
          return [{ kind: 'value', key: String(value).trim(), shows: old }];
        return [{ kind: 'other', shows: old }];
      }
    }
  });
  return coloured ? all : all.map((x) => ({ ...x, shows: { ...x.shows, colour: '' } }));
}

/** The text of a mapping of null alone, which is a no-value text; and how many other mappings there are. */
export function mappingsOf(xs: readonly unknown[]): {
  readonly noValue: string | null;
  readonly others: number;
} {
  let noValue: string | null = null;
  for (const m of xs) {
    if (text(m, 'type') === 'special') {
      if (NULLS.includes(text(m, 'options', 'match')))
        noValue ??= text(m, 'options', 'result', 'text');
    } else if (text(m, 'type') === 'value') {
      if (own(rec(m, 'options'), 'null') !== undefined)
        noValue ??= text(m, 'options', 'null', 'text');
    } else if (text(m, 'type') === '' && isOldNull(m)) noValue ??= text(m, 'text');
  }
  return { noValue: noValue === '' ? null : noValue, others: itemsOf(xs).length };
}

/** Whether a colour of the source is white, grey or black, or none that can be seen: no state and no hue. */
export const isPale = (colour: string): boolean => {
  const near = nearColour(colour);
  return !colourState(colour).sure && (near === null || near === 'none');
};

const rangeName = (from: unknown, to: unknown): string =>
  `${typeof from === 'number' || typeof from === 'string' ? String(from) : ''}–${
    typeof to === 'number' || typeof to === 'string' ? String(to) : ''
  }`;
const nameOf = (m: Match): string =>
  m.kind === 'value'
    ? String(m.value)
    : m.kind === 'range'
      ? rangeName(m.gte ?? m.gt, m.lte ?? m.lt)
      : (m.pattern ?? m.text ?? '');
/** A mapping in the report: what it takes, and what it showed. */
const inReport = (takes: string, said: string | null | undefined, colour: string): string =>
  `${takes} ${said == null || said === '' ? '' : `“${said}” `}${colour}`.trim();
export const entryName = (e: Entry): string => inReport(nameOf(e.match), e.text, e.colour);
function nameOfItem(i: Item): string {
  const takes =
    i.kind === 'value'
      ? i.key
      : i.kind === 'range'
        ? rangeName(i.from, i.to)
        : i.kind === 'regex'
          ? i.pattern
          : i.kind === 'special'
            ? i.match
            : '';
  return inReport(takes.slice(0, 100), i.shows.text?.slice(0, 100), i.shows.colour);
}
/** The arguments of the note `mappings` for these. */
export const lostArgs = (names: readonly string[]): { count: number; what: string } => ({
  count: names.length,
  what: names.slice(0, 50).join(', '),
});

/** So many mappings of a list are looked at one by one: far more than one of ours holds. The rest is lost as it is. */
const MAX_READ = 2000;
const MAX_NAMES = 1000;

/** Whether a colour of the source is one that a healthy state would hide: any but green. */
const isBad = (colour: string): boolean => {
  const { state, sure } = colourState(colour);
  return colour !== '' && !(sure && state === 'ok');
};

/** Collects one list. */
class Reader {
  readonly entries: Entry[] = [];
  readonly lost: string[] = [];
  lostColour = false;
  readonly look = new Set<string>();
  readonly labels: string[] = [];
  private read = 0;

  /** Whether one more item is worth reading: the list isn't over what ours holds. */
  hasRoom(): boolean {
    this.read += 1;
    return this.read <= MAX_READ && this.entries.length <= MAX_MAPPINGS;
  }

  /** Without a place here. */
  lose(item: Item): void {
    this.say(item);
    this.lostColour ||= item.shows.colour !== '';
  }
  /** Not the same here. */
  say(item: Item): void {
    if (this.lost.length < MAX_NAMES) this.lost.push(nameOfItem(item));
  }

  /** What a mapping shows here; null where that is nothing: the value stays as it is, and is no later mapping's. */
  shown(item: Item, r: Result = item.shows): Omit<Entry, 'match'> | null {
    if (r.icon) this.look.add('icon');
    const said = r.text === null ? '' : line(r.text, Infinity);
    const cut = line(said, MAX_MAPPING_TEXT).trim();
    if (cut !== said) this.look.add('long text');
    if (r.text !== null && cut === '') this.look.add('empty text');
    const pale = r.colour !== '' && isPale(r.colour);
    if (cut === '' && (pale || r.colour === '')) {
      if (pale) this.lose(item);
      return null;
    }
    const n = r.old ? parseFloat(r.text ?? '') : NaN;
    return {
      ...(cut === '' ? {} : { text: cut }),
      colour: pale ? '' : r.colour,
      ...(pale ? { pale } : {}),
      ...(Number.isFinite(n) ? { said: n } : {}),
    };
  }

  done(): MappingList {
    const { entries, cut } = fit(this.entries);
    const lost = [...this.lost, ...cut.map(entryName)];
    const lostColour = this.lostColour || cut.some((e) => e.colour !== '');
    const { labels } = this;
    return { entries, lost, lostColour, look: [...this.look], labels, unsure: [] };
  }
}

/** The numbers between two ends, each with or without its own. */
interface Span {
  readonly lo: number;
  readonly hi: number;
  readonly loOut: boolean;
  readonly hiOut: boolean;
}
const span = (lo: number, hi: number, loOut = false, hiOut = false): Span => ({
  lo,
  hi,
  loOut,
  hiOut,
});
const ALL = span(-Infinity, Infinity);
const some = (s: Span): boolean => s.lo < s.hi || (s.lo === s.hi && !s.loOut && !s.hiOut);

/** What is in both. */
const common = (s: Span, x: Span): Span => ({
  lo: Math.max(s.lo, x.lo),
  hi: Math.min(s.hi, x.hi),
  loOut: (s.lo >= x.lo && s.loOut) || (x.lo >= s.lo && x.loOut),
  hiOut: (s.hi <= x.hi && s.hiOut) || (x.hi <= s.hi && x.hiOut),
});

/** What of `s` is not in `x`. */
const without = (s: Span, x: Span): Span[] => {
  const both = common(s, x);
  if (!some(both)) return [s];
  return [
    { ...s, hi: both.lo, hiOut: !both.loOut },
    { ...s, lo: both.hi, loOut: !both.hiOut },
  ].filter(some);
};

/** `all`, in order and apart from each other, with `s`. */
function joined(all: readonly Span[], s: Span): Span[] {
  const before: Span[] = [];
  const after: Span[] = [];
  let [lo, hi, loOut, hiOut] = [s.lo, s.hi, s.loOut, s.hiOut];
  for (const x of all) {
    if (x.hi < lo || (x.hi === lo && x.hiOut && loOut)) before.push(x);
    else if (x.lo > hi || (x.lo === hi && x.loOut && hiOut)) after.push(x);
    else {
      loOut = lo === x.lo ? loOut && x.loOut : lo < x.lo ? loOut : x.loOut;
      hiOut = hi === x.hi ? hiOut && x.hiOut : hi > x.hi ? hiOut : x.hiOut;
      [lo, hi] = [Math.min(lo, x.lo), Math.max(hi, x.hi)];
    }
  }
  return [...before, span(lo, hi, loOut, hiOut), ...after];
}

/** What of `s` is in none of `taken`, which are in order: `max` pieces, then the rest as one. */
function left(s: Span, taken: readonly Span[], max: number): Span[] {
  const out: Span[] = [];
  let rest: Span = s;
  for (const x of taken) {
    // What is left is over what a list holds: one piece, to be cut as a whole.
    if (out.length >= max) break;
    const parts = without(rest, x);
    // What is before `x` is before all that follow.
    out.push(...parts.filter((p) => p.hi < x.hi || (p.hi === x.hi && p.hiOut && !x.hiOut)));
    const after = parts.find((p) => !out.includes(p));
    if (after === undefined) return out;
    rest = after;
  }
  return [...out, rest];
}

const lowOf = (m: Match): number => m.value ?? m.gte ?? m.gt ?? -Infinity;
const highOf = (m: Match): number => m.value ?? m.lte ?? m.lt ?? Infinity;
const matchOf = ({ lo, hi, loOut, hiOut }: Span): Match =>
  lo === hi
    ? { kind: 'value', value: lo }
    : {
        kind: 'range',
        ...(Number.isFinite(lo) ? { [loOut ? 'gt' : 'gte']: lo } : {}),
        ...(Number.isFinite(hi) ? { [hiOut ? 'lt' : 'lte']: hi } : {}),
      };
const spanOf = (m: Match): Span =>
  span(lowOf(m), highOf(m), m.gt !== undefined, m.lt !== undefined);
/** Whether `e` is about numbers, not texts. */
export const isNumbers = (e: Entry): boolean =>
  e.match.kind === 'value' || e.match.kind === 'range';

/** The part of `s` that a mapping can have, whose ends are 1e15 at most, and one at least; null for none. */
function held(s: Span): Span | null {
  if (s.lo > LIMIT || s.hi < -LIMIT) return null;
  const all = s.lo === -Infinity && s.hi === Infinity;
  const [low, high] = [
    all || (Number.isFinite(s.lo) && s.lo < -LIMIT),
    Number.isFinite(s.hi) && s.hi > LIMIT,
  ];
  const inside = {
    ...s,
    ...(low ? { lo: -LIMIT, loOut: false } : {}),
    ...(high ? { hi: LIMIT, hiOut: false } : {}),
  };
  return some(inside) ? inside : null;
}

/** `s` with ends that a mapping can have, and what is beyond them whole. */
const outward = (s: Span): Span =>
  s.lo > LIMIT
    ? span(LIMIT, Infinity, true)
    : s.hi < -LIMIT
      ? span(-Infinity, -LIMIT, false, true)
      : {
          ...s,
          ...(s.lo < -LIMIT ? { lo: -Infinity } : {}),
          ...(s.hi > LIMIT ? { hi: Infinity } : {}),
        };

/** `spans` as what thresholds must not call healthy, a few of them. Their ends are as they are, until they are painted. */
function gapEntries(spans: readonly Span[], max = 3): Entry[] {
  // The last of very many are one, from the lowest end to the highest.
  const rest = spans.slice(MAX_READ);
  const [lo, hi] = [
    rest.reduce((n, x) => Math.min(n, x.lo), Infinity),
    rest.reduce((n, x) => Math.max(n, x.hi), -Infinity),
  ];
  const all = [...spans.slice(0, MAX_READ), ...(rest.length === 0 ? [] : [span(lo, hi)])];
  const apart = all.reduce<Span[]>(joined, []);
  const [first, last] = [apart[0], apart.at(-1)];
  if (first === undefined || last === undefined) return [];
  const few = apart.length > max ? [{ ...first, hi: last.hi, hiOut: last.hiOut }] : apart;
  return few.map((s) => ({ match: matchOf(s), colour: '', gap: true }));
}

/** Those that stand for the trouble that `steps` say, where thresholds are lost: no other ones must call it healthy. */
export const troubleIn = (steps: readonly ColourStep[]): Entry[] =>
  gapEntries(
    steps.flatMap(({ from, colour }, i) =>
      isTrouble(colour) ? [span(from, steps[i + 1]?.from ?? Infinity, false, true)] : [],
    ),
  ).map((e) => ({ ...e, steps: true }));

/** What stands for `entries` where they are left out: the values that some of them gave a colour. */
export const gapsOf = (entries: readonly Entry[]): Entry[] =>
  gapEntries(
    entries
      .filter((e) => e.gap === true || (isBad(e.colour) && isNumbers(e)))
      .map((e) => spanOf(e.match)),
  );
/** One that may be of every value. */
export const ANY_GAP: Entry = { match: { kind: 'range' }, colour: '', gap: true };
/** Lost thresholds that may call every value bad. */
export const ANY_STEPS: Entry = { ...ANY_GAP, steps: true };
/** The mappings of the file in `entries`. */
export const real = (entries: readonly Entry[]): Entry[] => entries.filter((e) => e.gap !== true);

/** `all` cut to what a list holds; the values of those left out are still never healthy by thresholds. */
export function fit(
  all: readonly Entry[],
  max = MAX_MAPPINGS,
): {
  readonly entries: readonly Entry[];
  readonly cut: readonly Entry[];
} {
  if (all.length <= max) return { entries: all, cut: [] };
  const own1 = real(all);
  const most = own1.slice(0, max);
  const gaps = [...all.filter((e) => e.gap === true), ...own1.slice(max - 1)];
  const [one] = gapEntries(
    gapsOf(gaps).map((e) => spanOf(e.match)),
    1,
  );
  const gap =
    one !== undefined && all.some((e) => e.steps === true) ? { ...one, steps: true } : one;
  if (gap === undefined) return { entries: most, cut: own1.slice(max) };
  if (own1.length < max) return { entries: [...own1, gap], cut: [] };
  return { entries: [...most.slice(0, -1), gap], cut: own1.slice(max - 1) };
}

/** Whether `key` is a number as the source writes one, which is how it looks a value up. */
const isNumberKey = (key: string): boolean => String(Number(key)) === key;
const isOpen = (v: unknown): boolean => v == null || v === '';

/** How one release reads a list: `ends` of a range, and whether old lists are read as the newest does. */
interface Release {
  readonly open: boolean;
  readonly newest: boolean;
}

/** The numbers that a range takes; null for none, 'unread' for ends that are no numbers. */
function rangeSpan(
  { from, to, shows: { old } }: Extract<Item, { kind: 'range' }>,
  { open, newest }: Release,
): Span | null | 'unread' {
  // An old range had both ends. Where one is missing it took nothing, and is 0 once its file is read anew.
  if (old && !newest && (isOpen(from) || isOpen(to))) return null;
  const end = (v: unknown, far: number): number =>
    isOpen(v) ? (open && !old ? far : 0) : (number({ v }, 'v') ?? NaN);
  const s = span(end(from, -Infinity), end(to, Infinity));
  if (Number.isNaN(s.lo) || Number.isNaN(s.hi)) return 'unread';
  return some(s) ? s : null;
}

function readNumbers(items: readonly Item[], release: Release): MappingList {
  const out = new Reader();
  /** The values that no later mapping gets: those that show as they are, and those of a mapping that is lost. */
  let taken: Span[] = [];
  const gaps: Span[] = [];
  /** One that nobody can read may take every value. */
  let unread = false;
  const drop = (item: Item, s: Span): void => {
    taken = joined(taken, s);
    if (isBad(item.shows.colour)) gaps.push(s);
  };
  for (const item of items) {
    const { shows } = item;
    let s: Span | null | 'unread';
    if (item.kind === 'value') {
      const v = Number(item.key);
      // An old one was compared as a number once, and is as a text now.
      const near = shows.old && !release.newest && item.key !== '' && Number.isFinite(v);
      if (!(isNumberKey(item.key) || near)) continue;
      if (!Number.isFinite(v)) {
        out.lose(item);
        continue;
      }
      s = span(v, v);
    } else if (item.kind === 'range') s = rangeSpan(item, release);
    else if (item.kind === 'other') s = 'unread';
    else {
      if (item.kind === 'special' && item.match === 'nan') out.lose(item);
      continue;
    }
    if (s === null) continue;
    if (s === 'unread' || unread) {
      out.lose(item);
      drop(item, s === 'unread' ? ALL : s);
      unread = true;
      continue;
    }
    if (!out.hasRoom()) {
      if (shows.text === null && shows.colour === '') continue;
      out.lose(item);
      if (isBad(shows.colour)) gaps.push(s);
      continue;
    }
    const as = out.shown(item);
    if (as === null) {
      taken = joined(taken, s);
      continue;
    }
    const { state, sure } = colourState(shows.colour);
    const trouble = sure && state !== 'ok';
    let whole1 = true;
    for (const p of left(s, taken, MAX_MAPPINGS + 1)) {
      // An end that no mapping has here is open for a trouble.
      const far: Span = trouble
        ? {
            ...p,
            ...(p.hi === s.hi && p.hi > LIMIT && p.lo <= LIMIT ? { hi: Infinity } : {}),
            ...(p.lo === s.lo && p.lo < -LIMIT && p.hi >= -LIMIT ? { lo: -Infinity } : {}),
          }
        : p;
      const has = held(far);
      if (has !== null) out.entries.push({ match: matchOf(has), ...as });
      const rest = has === null ? [p] : without(p, has);
      whole1 &&= rest.length === 0 && far.lo === p.lo && far.hi === p.hi;
      for (const x of rest) drop(item, x);
      if (has === null || rest.length > 0) out.lostColour ||= isBad(shows.colour);
    }
    if (!whole1) out.say(item);
  }
  out.entries.push(...gapEntries(gaps));
  return out.done();
}

const isOldItem = (i: Item): boolean => i.shows.old;
/** Old lists as a file has them that is read anew: the values first. */
const upgraded = (items: readonly Item[]): readonly Item[] =>
  items.every(isOldItem)
    ? [...items.filter((i) => i.kind === 'value'), ...items.filter((i) => i.kind !== 'value')]
    : items;

/** How bad a mapping looks, as far as its colour says; one without leaves it to the thresholds. */
function looksBad(e: Entry | null): number {
  if (e?.gap === true) return 1.5;
  if (e === null || e.colour === '') return 1;
  const { state, sure } = colourState(e.colour);
  return !sure ? 2 : state === 'ok' ? 0 : 2 + SEVERITY[state];
}
const sameLook = (a: Entry | null, b: Entry | null): boolean =>
  (a?.text ?? '') === (b?.text ?? '') &&
  (a?.colour ?? '') === (b?.colour ?? '') &&
  a?.pale === b?.pale &&
  a?.said === b?.said;

/** Of two readings of one list, at each value the one that looks worse; of equals the first. */
function worstOf(a: MappingList, b: MappingList): MappingList {
  const lists = [a, b].map((l) =>
    l.entries.map((e) => ({ e, s: e.gap === true ? outward(spanOf(e.match)) : spanOf(e.match) })),
  );
  const ends = lists
    .flat()
    .flatMap(({ s }) => [s.lo, s.hi])
    .filter(Number.isFinite);
  const edges = [...new Set(ends)].sort((x, y) => x - y);
  const cells = [-Infinity, ...edges].flatMap((e, i): Span[] => [
    ...(e === -Infinity ? [] : [span(e, e)]),
    span(e, edges[i] ?? Infinity, e !== -Infinity, edges[i] !== undefined),
  ]);
  const out: { e: Entry; from: Entry; s: Span }[] = [];
  const unsure = new Set<string>();
  for (const c of cells) {
    const [x = null, y = null] = lists.map(
      (l) => l.find(({ s }) => without(c, s).length === 0)?.e ?? null,
    );
    if (!sameLook(x, y))
      for (const e of [x, y]) if (e !== null && e.gap !== true) unsure.add(entryName(e));
    const [best, other] = looksBad(y) > looksBad(x) ? [y, x] : [x, y];
    if (best === null) continue;
    const least = looksBad(best) > 2 && looksBad(other) === 1;
    const last = out.at(-1);
    // Neighbours that are one mapping are one again.
    if (last?.from === best && last.e.least === (least ? true : undefined) && last.s.hi === c.lo)
      last.s = { ...last.s, hi: c.hi, hiOut: c.hiOut };
    else out.push({ e: least ? { ...best, least } : best, from: best, s: c });
  }
  const all = out.map(({ e, s }): Entry => ({ ...e, match: matchOf(s) }));
  const merged = fit([...real(all), ...gapsOf(all.filter((e) => e.gap === true))]);
  return {
    entries: merged.entries,
    lost: [...new Set([...a.lost, ...b.lost, ...merged.cut.map(entryName)])],
    lostColour: a.lostColour || b.lostColour || merged.cut.some((e) => e.colour !== ''),
    look: [...new Set([...a.look, ...b.look])],
    labels: [],
    unsure: [...unsure],
  };
}

export interface ReadOptions {
  /** Its colours show in the source. */
  readonly coloured?: boolean;
  readonly ends?: Ends;
}

/** What the list says of numbers. A text and a pattern take none in the source either. */
export function numberMappings(
  xs: readonly unknown[],
  { coloured = true, ends = 'unsure' }: ReadOptions = {},
): MappingList {
  const items = itemsOf(xs, coloured);
  const anew = upgraded(items);
  const newest = readNumbers(anew, { open: true, newest: true });
  const unsure =
    anew.some((x, i) => x !== items[i]) ||
    items.some(
      (i) =>
        (i.kind === 'range' &&
          (isOpen(i.from) || isOpen(i.to)) &&
          (i.shows.old || ends === 'unsure')) ||
        (i.kind === 'value' && i.shows.old && !isNumberKey(i.key) && i.key !== ''),
    );
  return unsure
    ? worstOf(newest, readNumbers(items, { open: ends === 'open', newest: false }))
    : newest;
}

/** Whether a mapping without a place here takes a text; null where that isn't known. */
type Takes = (s: string) => boolean | null;

/**
 * What the list says of the texts of a table's label columns. `all`: it is that of all columns, whose mappings of numbers
 * leave labels alone here (T28-005), where the source reads "0" as a number: `labels` has them.
 */
export function textMappings(
  xs: readonly unknown[],
  { coloured = true, all = false, ends = 'unsure' }: ReadOptions & { readonly all?: boolean } = {},
): MappingList {
  const out = new Reader();
  const blocks: Takes[] = [];
  /** Texts that stay as they are, until a pattern would take one. */
  let kept = new Set<string>();
  const add = (match: Match, as: Omit<Entry, 'match'>): void => {
    out.entries.push({ match, ...as });
  };
  const onText = (key: string, item: Item): void => {
    const takes = blocks.map((b) => b(key));
    if (takes.includes(true) || kept.has(key)) return;
    const as = out.shown(item);
    if (takes.includes(null) || Array.from(key).length > MAX_FIELD_NAME) {
      if (as !== null) out.lose(item);
      blocks.push((s) => s === key);
    } else if (as !== null) add({ kind: 'text', text: key }, as);
    else kept.add(key);
  };
  for (const item of upgraded(itemsOf(xs, coloured))) {
    const shows = item.shows;
    if (!out.hasRoom()) {
      if (
        (shows.text !== null || shows.colour !== '') &&
        !(item.kind === 'special' && item.match === 'nan')
      )
        out.lose(item);
      continue;
    }
    switch (item.kind) {
      case 'value':
        if (all && isNumberKey(item.key)) {
          if (out.labels.length < MAX_NAMES) out.labels.push(item.key);
          kept.add(item.key);
        } else onText(item.key, item);
        break;
      case 'range': {
        const readings = [
          rangeSpan(item, { open: true, newest: true }),
          rangeSpan(item, { open: ends === 'open', newest: false }),
        ];
        if (readings.every((r) => r === null)) break;
        if (all) out.labels.push(rangeName(item.from, item.to));
        else out.lose(item);
        blocks.push((s) => {
          const v = parseFloat(s);
          if (Number.isNaN(v)) return false;
          const [x = null, y = null] = readings.map((r) =>
            r === 'unread' ? null : r !== null && v >= r.lo && v <= r.hi,
          );
          return x === y ? x : null;
        });
        break;
      }
      case 'special':
        if (item.match === 'empty') onText('', item);
        // The source takes the text for the boolean.
        else if (item.match === 'true' || item.match === 'false') onText(item.match, item);
        break;
      case 'regex': {
        const source = anchored(item.pattern);
        if (source?.pattern === '^$') {
          onText('', item);
          break;
        }
        const pattern = portable(item.pattern);
        const program = pattern === null ? null : compileRegex(pattern);
        const takes: Takes = (s) =>
          program === null ? null : fullMatch(program, normaliseName(s));
        // A name that a pattern takes in part keeps the rest of itself there, and `$1` is a part of it.
        const complete =
          source !== null &&
          whole(source.pattern).length <= source.pattern.length &&
          (!source.flags.includes('g') || source.pattern.startsWith('^')) &&
          !/\$[\d&$`'<]/.test(shows.text ?? '');
        const cut = shows.text !== null && !complete;
        const as = out.shown(item, cut ? { ...shows, text: null } : shows);
        // A name that stays as it is has to say so before the pattern.
        const mine = [...kept].filter((s) => takes(s) === true && s !== '');
        const said = mine.every((s) => line(s, MAX_MAPPING_TEXT) === s);
        if (pattern === null || blocks.length > 0 || as === null || !said) {
          if (as !== null || cut) out.lose(item);
          blocks.push(takes);
          break;
        }
        // Its colour stays, and the name that it can't write is the one it has.
        if (cut) out.say(item);
        for (const s of mine) add({ kind: 'text', text: s }, { text: s, colour: '' });
        kept = new Set([...kept].filter((s) => !mine.includes(s)));
        // Ours never takes a label that is empty or missing: it stays as it is, and is no later mapping's.
        if (takes('') === true && !kept.has('')) {
          if (!out.entries.some((e) => e.match.text === ''))
            out.labels.push(`empty (${item.pattern})`);
          kept.add('');
        }
        add({ kind: 'regex', pattern }, as);
        break;
      }
      case 'other':
        out.lose(item);
        blocks.push(() => null);
    }
  }
  return out.done();
}

/** The mappings that one gap can become more than itself: two, where some thresholds are worse above and some below. */
const spare = ({ thresholds, others }: Judges): number =>
  others === true || new Set(thresholds.map((t) => t.direction)).size > 1 ? 1 : 0;

/** What may judge the fields of a list: the panel's thresholds, or their own (T28-003). */
export interface Judges {
  /** Those in force here, as values. */
  readonly thresholds: readonly Thresholds[];
  /** The steps of the source, for a mapping without a colour. */
  readonly steps: readonly (readonly ColourStep[])[];
  /** There may be others that nobody looked at: any value may be healthy by them, and any bad. */
  readonly others?: true;
}

/** Lists of one field configuration, each whole, by what it is of. */
export interface PaintInput {
  readonly lists: readonly (readonly Entry[])[];
  readonly kind: DataVisKind;
  /** What judges the fields of each list; absent: nothing. */
  readonly judges?: readonly Judges[];
  /** Write the steps as ranges after each list. */
  readonly ranges?: boolean;
  /** The colours that series, tiles or bars have of their own, and those of the source. */
  readonly painted?: readonly Swatch[];
}
/** A colour of ours, and that of the source which it is of. */
interface Swatch {
  readonly token: ColourToken;
  readonly source: string;
}
export interface Painted {
  readonly lists: readonly (readonly FieldMapping[])[];
  readonly notes: readonly {
    readonly code: NoteCode;
    readonly args: Readonly<Record<string, string | number>>;
  }[];
  /** What the lists had no room for once they were in parts. */
  readonly cut: readonly string[];
  /** The series colours with those of the source that they are of. */
  readonly colours: readonly Swatch[];
}

/** The colour of the step that `v` is in; null without steps. */
export const stepAt = (steps: readonly ColourStep[], v: number): string | null =>
  (steps.findLast((s) => v >= s.from) ?? steps[0])?.colour ?? null;

/** Some numbers that `m` takes: one in each part that the edges `at` make of it. */
function samples(m: Match, edges: readonly number[]): number[] {
  if (m.kind === 'value') return [lowOf(m)];
  const [lo, hi] = [lowOf(m), highOf(m)];
  const ends = [lo, ...edges.filter((e) => e > lo && e < hi).sort((a, b) => a - b), hi];
  const inner = ends.slice(1).map((b, i) => {
    const a = ends[i] ?? lo;
    if (a === -Infinity) return b - Math.max(1, Math.abs(b));
    return b === Infinity ? a + Math.max(1, Math.abs(a)) : a + (b - a) / 2;
  });
  return [
    ...inner,
    ...ends.slice(1, -1),
    ...(m.gte === undefined ? [] : [lo]),
    ...(m.lte === undefined ? [] : [hi]),
  ];
}

const badOf = (s: string | null): number =>
  s !== null && Object.hasOwn(SEVERITY, s) ? SEVERITY[s as keyof typeof SEVERITY] : 0;
const worse = (a: string, b: string): string =>
  badOf(colourState(a).state) >= badOf(colourState(b).state) ? a : b;

/** `e` in parts, each in one step. */
const parted = (e: Entry, edges: readonly number[]): Entry[] => {
  const s = spanOf(e.match);
  const ends = [-Infinity, ...edges.filter(Number.isFinite), Infinity];
  return ends.slice(1).flatMap((to, i) => {
    const part = common(s, span(ends[i] ?? to, to, false, true));
    return some(part) ? [{ ...e, match: matchOf(part) }] : [];
  });
};

/** `entries` with neighbours of one look that touch as one again. */
function rejoined(entries: readonly Entry[]): Entry[] {
  const out: Entry[] = [];
  for (const e of entries) {
    const last = out.at(-1);
    if (last?.least === true && e.least === true && sameLook(last, e)) {
      const [a, b] = [spanOf(last.match), spanOf(e.match)];
      if (a.hi === b.lo && a.hiOut !== b.loOut) {
        out[out.length - 1] = { ...e, match: matchOf({ ...a, hi: b.hi, hiOut: b.hiOut }) };
        continue;
      }
    }
    out.push(e);
  }
  return out;
}

/** The entries of `steps`: from each step's value up to the next one's. */
function rangesOf(steps: readonly ColourStep[]): Entry[] {
  return steps.flatMap(({ from, colour }, i) => {
    if (isPale(colour)) return [];
    const to = steps[i + 1]?.from ?? Infinity;
    return [{ match: matchOf({ lo: from, hi: to, loOut: false, hiOut: true }), colour }];
  });
}

/** Whether ours can't say these steps, which gave the notes `codes`, and ranges can. */
export function needsRanges(steps: readonly ColourStep[], codes: readonly NoteCode[]): boolean {
  if (steps.length < 2 || steps.some((s) => Number.isFinite(s.from) && Math.abs(s.from) > LIMIT))
    return false;
  const hued = steps.some(({ colour }) => !colourState(colour).sure && !isPale(colour));
  const cant: readonly NoteCode[] = ['thresholdZero', 'thresholdsMixed', 'thresholdsDropped'];
  return hued || codes.some((c) => cant.includes(c));
}

/**
 * Unknown, for those of `m` that some of the thresholds call healthy, where a lost mapping or lost thresholds gave them
 * another colour. The fields of one list can have different ones.
 */
function unknownIn(m: Match, { thresholds: all, others }: Judges): FieldMapping[] {
  const ends = (direction: Thresholds['direction']): number[] =>
    all.flatMap((t) =>
      t.direction !== direction || t.steps.length === 0
        ? []
        : [Math[direction === 'above' ? 'min' : 'max'](...t.steps.map((s) => s.value))],
    );
  const [above, below] = [ends('above'), ends('below')];
  const low = above.length === 0 ? [] : [span(-Infinity, Math.max(...above), false, true)];
  const high = below.length === 0 ? [] : [span(Math.min(...below), Infinity, true)];
  // Together they can be every number, and a range has an end at least.
  const [a, b] = [low[0], high[0]];
  const { lo, hi } = spanOf(m);
  const halves = lo === -Infinity && hi === Infinity;
  const fine =
    others === true && !halves
      ? [span(-Infinity, Infinity)]
      : others === true || (a !== undefined && b !== undefined && b.lo < a.hi)
        ? [span(-Infinity, 0, false, true), span(0, Infinity)]
        : [...low, ...high];
  return fine.flatMap((f): FieldMapping[] => {
    const both = common(spanOf(m), f);
    return some(both)
      ? [{ match: matchOf(outward(both)), colour: { role: 'state', state: 'unknown' } }]
      : [];
  });
}

const ofNumbers = ({ match: { kind } }: FieldMapping): boolean =>
  kind === 'value' || kind === 'range';

/**
 * The mappings of a table, `all`, where columns lost their lists, `lost`: without those that such a column would show in
 * place of its own, and with Unknown for values that the thresholds would call healthy. `names`: what isn't shown.
 */
export function withoutLists(
  all: readonly FieldMapping[],
  lost: readonly (readonly FieldMapping[])[],
  thresholds: readonly Thresholds[],
): { readonly mappings: readonly FieldMapping[]; readonly names: readonly string[] } {
  const judges: Judges = { thresholds, steps: [] };
  // An empty list doesn't say whether it was of a label.
  const gone = (numbers: boolean): boolean =>
    lost.some((l) => l.length === 0 || l.some((m) => ofNumbers(m) === numbers));
  const [numbers, texts] = [gone(true), gone(false)];
  const kept = all.filter((m) => !(ofNumbers(m) ? numbers : texts));
  const dropped = [...all.filter((m) => !kept.includes(m)), ...lost.flat()];
  const name = ({ match, text: said }: FieldMapping): string => inReport(nameOf(match), said, '');
  const unknown = (ms: readonly FieldMapping[], max: number): FieldMapping[] =>
    gapEntries(
      ms
        .filter((m) => ofNumbers(m) && m.colour !== undefined && m.colour.state !== 'ok')
        .map((m) => spanOf(m.match)),
      max,
    ).flatMap((e) => unknownIn(e.match, judges));
  const gaps = unknown(dropped, 3);
  if (kept.length + gaps.length <= MAX_MAPPINGS)
    return { mappings: [...kept, ...gaps], names: dropped.map(name) };
  const cut = kept.splice(MAX_MAPPINGS - 1 - spare(judges));
  return {
    mappings: [...kept, ...unknown([...dropped, ...cut], 1)],
    names: [...dropped, ...cut].map(name),
  };
}

/** `ms` without those whose match an earlier one has: that one takes its values. */
const reached = (ms: readonly FieldMapping[]): FieldMapping[] => {
  const seen = new Set<string>();
  return ms.filter(({ match }) => seen.size < seen.add(JSON.stringify(match)).size);
};

const NO_JUDGES: Judges = { thresholds: [], steps: [] };

/** The lists with colours as ours; null when the steps can't be ranges beside them. */
export function paintMappings(input: PaintInput): Painted | null {
  const { kind, ranges = false } = input;
  const judgesOf = (i: number): Judges => input.judges?.[i] ?? NO_JUDGES;
  const states: string[] = [];
  const looks: string[] = [];
  /** Coloured for an infinite value in the source, and not here. */
  const endless: string[] = [];
  /** Without a colour, over steps of several. */
  const over: Match[] = [];
  const cut: string[] = [];
  const lists = input.lists.map((entries, n) => {
    const judges = judgesOf(n);
    const { thresholds, steps: all, others } = judges;
    const edges = [...new Set(all.flatMap((xs) => xs.map((s) => s.from)))].sort((a, b) => a - b);
    const several = all.some((xs) => xs.length > 1);
    const at = (v: number): string[] => all.map((xs) => stepAt(xs, v) ?? '');
    // One whose colour goes by the steps can't be said where those may be others: Unknown.
    const unsaid = (e: Entry): boolean =>
      others === true &&
      e.gap !== true &&
      isNumbers(e) &&
      (e.least === true || (e.colour === '' && e.said !== undefined));
    cut.push(...entries.filter(unsaid).map(entryName));
    const mine = entries
      .map((e): Entry => (unsaid(e) ? { match: e.match, colour: '', gap: true } : e))
      .flatMap((e) => (e.least === true ? parted(e, edges) : [e]))
      .map((e): Entry => {
        if (e.gap === true || e.pale === true || !isNumbers(e)) return e;
        if (e.colour !== '' && (e.least !== true || (thresholds.length === 0 && !ranges))) return e;
        const colours = [...new Set(samples(e.match, edges).flatMap(at))];
        if (e.colour !== '') return { ...e, colour: [e.colour, ...colours].reduce(worse) };
        let colour = ranges ? (colours[0] ?? '') : '';
        if (ranges && colours.length > 1) over.push(e.match);
        if (e.said !== undefined && several) {
          // Releases that read an old file anew colour it by the number in its text, the others by the value.
          const others = at(e.said);
          if (
            colours.some((c) => others.some((o) => colourState(c).state !== colourState(o).state))
          ) {
            states.push(nameOf(e.match));
            colour = [...others, ...colours].reduce(worse);
          }
        }
        return isPale(colour) ? e : { ...e, colour };
      });
    if (ranges) return [...mine, ...rangesOf(all[0] ?? [])];
    // The parts of one can be more than a list holds.
    const fitted = fit(rejoined(mine), MAX_MAPPINGS - 3 * spare(judges));
    cut.push(...fitted.cut.map(entryName));
    return fitted.entries;
  });
  if (ranges && input.lists.some((l) => real(l).length < l.length)) return null;
  if (ranges && (over.length > 0 || lists.some((l) => l.length > MAX_MAPPINGS))) return null;

  // A line has no colour for a value, and a dial none but a state's.
  const shows = kind !== 'line' && kind !== 'gauge';
  const others = [
    ...new Set(
      lists
        .flat()
        .map((e) => e.colour)
        .filter((c) => c !== '' && !colourState(c).sure),
    ),
  ];
  const tokens = mappedTokens(others, shows ? (input.painted ?? []) : []);
  const paint = (
    { match, text: said, colour, pale }: Entry,
    { thresholds, others }: Judges,
  ): FieldMapping => {
    const { state, sure } = colourState(colour);
    const token = tokens.get(colour);
    const as: FieldMapping = {
      match,
      ...(said === undefined ? {} : { text: said }),
      ...(colour === ''
        ? {}
        : {
            colour: sure
              ? { role: 'state', state }
              : { role: 'series', index: COLOUR_TOKENS.indexOf(token ?? 'series-1') },
          }),
    };
    if (colour === '' && pale !== true) return as;
    if (kind === 'line') {
      (sure ? states : looks).push(sure ? nameOf(match) : 'colour');
      return as;
    }
    const number1 = match.kind === 'value' || match.kind === 'range';
    const judged = number1 ? thresholds : [];
    // An infinite value is no mapping's here, and has the state of its step.
    const ends = [lowOf(match), highOf(match)].filter((v) => !Number.isFinite(v));
    const wrong = judged.some((by) =>
      sure && colour !== ''
        ? ends.some((v) => stateOf(by, v) !== state)
        : [
            ...samples(
              match,
              by.steps.map((s) => s.value),
            ),
            ...ends,
          ].some((v) => {
            const step = stateOf(by, v);
            const look = kind === 'gauge' || !Number.isFinite(v) ? null : lookOf(as, step);
            return (look === null ? step : look.state) !== null;
          }),
    );
    if (judged.length === 0 && number1 && !ranges && isBad(colour) && ends.length > 0)
      endless.push(nameOf(match));
    // What thresholds that nobody looked at make of it.
    const may = others === true && number1 && (!sure || colour === '' || ends.length > 0);
    if (wrong || may) states.push(nameOf(match));
    else if (pale === true || (!sure && kind === 'gauge')) looks.push('colour');
    return as;
  };
  const out = lists.map((l, n) => {
    const judges = judgesOf(n);
    const steps = l.filter((e) => e.steps === true);
    /** A mapping without a colour, Unknown before where the thresholds that are lost may call its values bad. */
    const under = (e: Entry): FieldMapping[] =>
      e.colour !== '' || !isNumbers(e)
        ? []
        : steps.flatMap((g) => {
            const both = common(spanOf(e.match), spanOf(g.match));
            return some(both)
              ? unknownIn(matchOf(both), judges).map((m) => ({
                  ...m,
                  ...(e.text === undefined ? {} : { text: e.text }),
                }))
              : [];
          });
    const all = (some1: readonly Entry[]): FieldMapping[] =>
      some1.flatMap((e) =>
        e.gap === true ? unknownIn(e.match, judges) : [...under(e), paint(e, judges)],
      );
    const whole = reached(all(l));
    if (whole.length <= MAX_MAPPINGS) return whole;
    // Their texts go, before a value looks healthier than there.
    const plain = (e: Entry): boolean => e.gap !== true && e.colour === '' && isNumbers(e);
    cut.push(...l.filter(plain).map(entryName));
    return reached(all(l.filter((e) => !plain(e))));
  });
  const list1 = (xs: readonly string[]): string => [...new Set(xs)].join(', ');
  return {
    lists: out,
    cut,
    notes: [
      ...(states.length === 0
        ? []
        : [{ code: 'mappedState' as const, args: { what: list1(states) } }]),
      ...(looks.length === 0
        ? []
        : [{ code: 'mappedLook' as const, args: { what: list1(looks) } }]),
      ...(endless.length === 0
        ? []
        : [{ code: 'mappedInfinite' as const, args: { what: list1(endless) } }]),
    ],
    colours: shows
      ? others.map((source) => ({ source, token: tokens.get(source) ?? 'series-1' }))
      : [],
  };
}

/** The colours of the mappings in `xs`, in their order. */
export const coloursIn = (xs: readonly unknown[]): string[] =>
  itemsOf(xs).flatMap((i) => (i.shows.colour === '' ? [] : [i.shows.colour]));
/** Whether a mapping among `xs` gives a value a colour. One of no value alone doesn't count: nothing is painted there. */
export const mapsColour = (xs: readonly unknown[]): boolean => coloursIn(xs).length > 0;
/** The mappings of an override's properties; null when it has none of its own. */
export const mappingsIn = (props: readonly unknown[]): readonly unknown[] | null => {
  const p = props.findLast((x) => text(x, 'id') === 'mappings');
  return p === undefined ? null : list(p, 'value');
};

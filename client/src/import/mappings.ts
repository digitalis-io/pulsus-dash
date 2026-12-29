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
import { colourState, type ColourStep } from './thresholds';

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
}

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
}
export const NO_MAPPINGS: MappingList = {
  entries: [],
  lost: [],
  lostColour: false,
  look: [],
  labels: [],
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
        return NULLS.includes(match) ? [] : [{ kind: 'special', match, shows }];
      }
      default: {
        // The first forms: `value` or `from` and `to` beside `text`, with 1 and 2 as types or none.
        if (isOldNull(m)) return [];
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
  return inReport(takes, i.shows.text, i.shows.colour);
}
/** The arguments of the note `mappings` for these. */
export const lostArgs = (names: readonly string[]): { count: number; what: string } => ({
  count: names.length,
  what: names.join(', '),
});

/** Collects one list. */
class Reader {
  readonly entries: Entry[] = [];
  readonly lost: string[] = [];
  lostColour = false;
  readonly look: string[] = [];
  readonly labels: string[] = [];

  /** Without a place here. */
  lose(item: Item): void {
    this.lost.push(nameOfItem(item));
    this.lostColour ||= item.shows.colour !== '';
  }

  /** What a mapping shows here; null where that is nothing: the value stays as it is, and is no later mapping's. */
  shown(item: Item, r: Result = item.shows): Omit<Entry, 'match'> | null {
    if (r.icon) this.look.push('icon');
    const said = r.text === null ? '' : line(r.text, Infinity);
    const cut = line(said, MAX_MAPPING_TEXT).trim();
    if (cut !== said) this.look.push('long text');
    if (r.text !== null && cut === '') this.look.push('empty text');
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
    for (const e of this.entries.splice(MAX_MAPPINGS)) {
      this.lost.push(entryName(e));
      this.lostColour ||= e.colour !== '';
    }
    const { entries, lost, lostColour, look, labels } = this;
    return { entries, lost, lostColour, look, labels };
  }
}

/** The numbers between two ends, each with or without its own. */
interface Span {
  readonly lo: number;
  readonly hi: number;
  readonly loOut: boolean;
  readonly hiOut: boolean;
}
const some = (s: Span): boolean => s.lo < s.hi || (s.lo === s.hi && !s.loOut && !s.hiOut);

/** What of `s` is not in `x`. */
const without = (s: Span, x: Span): Span[] => {
  const both: Span = {
    lo: Math.max(s.lo, x.lo),
    hi: Math.min(s.hi, x.hi),
    loOut: (s.lo >= x.lo && s.loOut) || (x.lo >= s.lo && x.loOut),
    hiOut: (s.hi <= x.hi && s.hiOut) || (x.hi <= s.hi && x.hiOut),
  };
  if (!some(both)) return [s];
  return [
    { ...s, hi: both.lo, hiOut: !both.loOut },
    { ...s, lo: both.hi, loOut: !both.hiOut },
  ].filter(some);
};

const matchOf = ({ lo, hi, loOut, hiOut }: Span): Match =>
  lo === hi
    ? { kind: 'value', value: lo }
    : {
        kind: 'range',
        ...(Number.isFinite(lo) ? { [loOut ? 'gt' : 'gte']: lo } : {}),
        ...(Number.isFinite(hi) ? { [hiOut ? 'lt' : 'lte']: hi } : {}),
      };

/** An end of a range: open for null; NaN for what is no number. */
const endOf = (v: unknown, open: number): number =>
  v == null || v === '' ? open : (number({ v }, 'v') ?? NaN);

/** Whether `key` is a number as the source writes one, which is how it looks a value up. */
const isNumberKey = (key: string): boolean => String(Number(key)) === key;

/** What the list says of numbers. A text and a pattern take none in the source either. */
export function numberMappings(xs: readonly unknown[], coloured = true): MappingList {
  const out = new Reader();
  /** Of values that show as they are: no later mapping's. */
  let taken: Span[] = [];
  for (const item of itemsOf(xs, coloured)) {
    const shows = item.shows;
    let span: Span | null = null;
    if (item.kind === 'value') {
      const v = Number(item.key);
      // An old one was compared as a number in some releases, as a text in others.
      const near = shows.old && item.key !== '' && Number.isFinite(v);
      if (!isNumberKey(item.key) && !near) continue;
      if (!(Math.abs(v) <= LIMIT)) {
        out.lose(item);
        continue;
      }
      if (!isNumberKey(item.key)) out.lost.push(nameOfItem(item));
      span = { lo: v, hi: v, loOut: false, hiOut: false };
    } else if (item.kind === 'range') {
      let [lo, hi] = [endOf(item.from, -Infinity), endOf(item.to, Infinity)];
      if (lo > hi) continue;
      if (Number.isNaN(lo) || Number.isNaN(hi) || lo > LIMIT || hi < -LIMIT) {
        out.lose(item);
        continue;
      }
      const { state, sure } = colourState(shows.colour);
      const trouble = sure && state !== 'ok';
      if (lo === -Infinity && hi === Infinity && !trouble) {
        // Every value is this one's, and none is a later one's.
        out.lose(item);
        taken = [{ lo, hi, loOut: false, hiOut: false }];
        continue;
      }
      // An end that no mapping has here: farther for a trouble, nearer for any other.
      const far = trouble ? Infinity : LIMIT;
      const beyond = (v: number): boolean => Number.isFinite(v) && Math.abs(v) > LIMIT;
      if (beyond(lo) || beyond(hi) || (lo === -Infinity && hi === Infinity))
        out.lost.push(nameOfItem(item));
      if (beyond(lo)) lo = -far;
      if (beyond(hi)) hi = far;
      if (lo === -Infinity && hi === Infinity) lo = -LIMIT;
      span = { lo, hi, loOut: false, hiOut: false };
    } else {
      if (item.kind === 'other' || (item.kind === 'special' && item.match === 'nan'))
        out.lose(item);
      continue;
    }
    const as = out.shown(item);
    if (as === null) {
      taken.push(span);
      continue;
    }
    const left = taken.reduce((ps, x) => ps.flatMap((p) => without(p, x)), [span]);
    for (const p of left) out.entries.push({ match: matchOf(p), ...as });
  }
  return out.done();
}

/** Whether a mapping without a place here takes a text; null where that isn't known. */
type Takes = (s: string) => boolean | null;

/**
 * What the list says of the texts of a table's label columns. `all`: it is that of all columns, whose mappings of numbers
 * leave labels alone here (T28-005), where the source reads "0" as a number: `labels` has them.
 */
export function textMappings(
  xs: readonly unknown[],
  { coloured = true, all = false }: { coloured?: boolean; all?: boolean } = {},
): MappingList {
  const out = new Reader();
  const blocks: Takes[] = [];
  /** Numbers as texts that stay as they are, until a pattern would take one. */
  let kept: string[] = [];
  const add = (match: Match, as: Omit<Entry, 'match'>): void => {
    out.entries.push({ match, ...as });
  };
  const onText = (key: string, item: Item): void => {
    const as = out.shown(item);
    const takes = blocks.map((b) => b(key));
    if (takes.includes(true) || kept.includes(key)) return;
    if (takes.includes(null) || Array.from(key).length > MAX_FIELD_NAME) {
      if (as !== null) out.lose(item);
      blocks.push((s) => s === key);
    } else if (as !== null) add({ kind: 'text', text: key }, as);
    else kept.push(key);
  };
  for (const item of itemsOf(xs, coloured)) {
    const shows = item.shows;
    switch (item.kind) {
      case 'value':
        if (all && isNumberKey(item.key)) {
          out.labels.push(item.key);
          kept.push(item.key);
        } else onText(item.key, item);
        break;
      case 'range': {
        const [lo, hi] = [endOf(item.from, -Infinity), endOf(item.to, Infinity)];
        if (lo > hi) break;
        if (all) out.labels.push(rangeName(item.from, item.to));
        else out.lose(item);
        blocks.push((s) => {
          const v = parseFloat(s);
          return v >= lo && v <= hi;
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
        const as = out.shown(
          item,
          shows.text === null || complete ? shows : { ...shows, text: null },
        );
        const cut = shows.text !== null && shows.text !== '' && !complete;
        // A name that stays as it is has to say so before the pattern.
        const mine = kept.filter((s) => takes(s) === true && s !== '');
        const said = mine.every((s) => line(s, MAX_MAPPING_TEXT) === s);
        if (pattern === null || blocks.length > 0 || as === null || !said) {
          if (as !== null || cut) out.lose(item);
          blocks.push(takes);
          break;
        }
        // Its colour stays, and the name that it can't write is the one it has.
        if (cut) out.lost.push(nameOfItem(item));
        if (takes('') === true) out.labels.push(`empty (${item.pattern})`);
        for (const s of mine) add({ kind: 'text', text: s }, { text: s, colour: '' });
        kept = kept.filter((s) => !mine.includes(s));
        add({ kind: 'regex', pattern }, as);
        break;
      }
      case 'other':
        out.lose(item);
    }
  }
  return out.done();
}

/** Lists of one field configuration, each whole, by what it is of. */
export interface PaintInput {
  readonly lists: readonly (readonly Entry[])[];
  readonly kind: DataVisKind;
  /** The thresholds in force here. */
  readonly thresholds?: Thresholds | undefined;
  /** The steps of the source, for a mapping without a colour. */
  readonly steps?: readonly ColourStep[] | null;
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
  /** The series colours with those of the source that they are of. */
  readonly colours: readonly Swatch[];
}

/** The colour of the step that `v` is in; null without steps. */
export const stepAt = (steps: readonly ColourStep[], v: number): string | null =>
  (steps.findLast((s) => v >= s.from) ?? steps[0])?.colour ?? null;

const lowOf = (m: Match): number => m.value ?? m.gte ?? m.gt ?? -Infinity;
const highOf = (m: Match): number => m.value ?? m.lte ?? m.lt ?? Infinity;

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

/** The lists with colours as ours; null when the steps can't be ranges beside them. */
export function paintMappings(input: PaintInput): Painted | null {
  const { kind, thresholds, ranges = false } = input;
  const steps = input.steps ?? [];
  const states: string[] = [];
  const looks: string[] = [];
  const edges = steps.map((s) => s.from);
  /** Without a colour, over steps of several. */
  const over: Match[] = [];
  const lists = input.lists.map((entries) => {
    const mine = entries.map((e): Entry => {
      if (e.colour !== '' || e.pale === true || e.match.kind === 'text' || e.match.kind === 'regex')
        return e;
      const colours = [...new Set(samples(e.match, edges).map((v) => stepAt(steps, v) ?? ''))];
      let colour = ranges ? (colours[0] ?? '') : '';
      if (ranges && colours.length > 1) over.push(e.match);
      if (e.said !== undefined && steps.length > 1) {
        // Releases that read an old file anew colour it by the number in its text, the others by the value.
        const other = stepAt(steps, e.said) ?? '';
        if (colours.some((c) => colourState(c).state !== colourState(other).state)) {
          states.push(nameOf(e.match));
          colour = [other, ...colours].reduce(worse);
        }
      }
      return isPale(colour) ? e : { ...e, colour };
    });
    return ranges ? [...mine, ...rangesOf(steps)] : mine;
  });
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
  const levels = thresholds?.steps.map((s) => s.value) ?? [];
  const paint = ({ match, text: said, colour, pale }: Entry): FieldMapping => {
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
    const by = !number1 || thresholds === undefined ? null : thresholds;
    // An infinite value is no mapping's here, and has the state of its step.
    const ends = [lowOf(match), highOf(match)].filter((v) => !Number.isFinite(v));
    const wrong =
      by !== null &&
      (sure && colour !== ''
        ? ends.some((v) => badOf(stateOf(by, v)) < badOf(state))
        : samples(match, levels).some((v) => {
            const step = stateOf(by, v);
            const look = kind === 'gauge' ? null : lookOf(as, step);
            return (look === null ? step : look.state) !== null;
          }));
    if (wrong) states.push(nameOf(match));
    else if (pale === true || (!sure && kind === 'gauge')) looks.push('colour');
    return as;
  };
  const out = lists.map((l) => l.map(paint));
  const list1 = (xs: readonly string[]): string => [...new Set(xs)].join(', ');
  return {
    lists: out,
    notes: [
      ...(states.length === 0
        ? []
        : [{ code: 'mappedState' as const, args: { what: list1(states) } }]),
      ...(looks.length === 0
        ? []
        : [{ code: 'mappedLook' as const, args: { what: list1(looks) } }]),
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

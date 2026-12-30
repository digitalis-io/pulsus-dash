/**
 * The search box of the log page (T09 §4.10): words, "a text in quotes", `field:value`, `-field:value`, `field:a,b`,
 * `field:>500`, `level:error`, or a whole LogQL query. It says how it took each word, and in doubt searches for the
 * text: a search for the wrong text shows itself, a filter on the wrong field looks like an answer. Every word is in the
 * edits, or `boxNotice` has the reason.
 */
import { tq } from '../../../i18n/messages.logQuery';
import type { Bound, Edit, FieldParser, FieldRef, FieldSource } from './edit';
import { amountOf, numberKind } from './literals';
import { readQuery, type Span } from './read';

/** A field of the API's answer, as far as the box needs it. */
export interface KnownField extends FieldRef {
  readonly type: 'string' | 'int' | 'float' | 'boolean' | 'duration' | 'bytes';
  readonly lines: number;
  readonly values: readonly { readonly value: string }[];
}

/** The API's answer about fields. */
export interface KnownFields {
  readonly fields: readonly KnownField[];
  /** The field that holds the level. */
  readonly level?: {
    readonly field: string;
    readonly source: FieldSource;
    readonly parsers: readonly FieldParser[];
  };
  /** Whether these are all the fields there are; a sample may have missed some. */
  readonly complete: boolean;
  /** The query has no lines, so nobody can tell what is a field. */
  readonly noLines?: boolean;
}

export type BoxItem = Span &
  (
    | {
        readonly as: 'text';
        readonly text: string;
        readonly not: boolean;
        /** Why a word with a colon is searched for as text; null for a plain word. */
        readonly because: 'address' | 'no-field' | 'no-number' | null;
        /** The name before the colon, when it is no field or can't be compared. */
        readonly name: string | null;
        /** Fields with names like it. */
        readonly near: readonly string[];
        readonly complete: boolean;
      }
    | {
        readonly as: 'field';
        readonly field: FieldRef;
        readonly not: boolean;
        readonly values: readonly string[];
        /** In large or small letters: a level. */
        readonly anyCase: boolean;
      }
    | { readonly as: 'range'; readonly field: FieldRef; readonly bound: Bound }
    /** No such field, but some with names like it: asks, and searches for nothing. */
    | {
        readonly as: 'unknown';
        readonly name: string;
        readonly near: readonly string[];
        readonly complete: boolean;
      }
    /** A field without a value yet. */
    | { readonly as: 'no-value'; readonly name: string }
    /** The fields aren't loaded. */
    | { readonly as: 'no-fields'; readonly name: string }
    /** A comparison can't be left out: lines without the field have neither it nor its opposite. */
    | {
        readonly as: 'no-range';
        readonly text: string;
        readonly name: string;
        /** What to write for the opposite. */
        readonly instead: string;
      }
    /** Together with other words no line could pass, so none of them is used. */
    | { readonly as: 'conflict'; readonly text: string }
  );

export type BoxReading =
  /** The text is a query of its own and takes the place of the one before. */
  | { readonly kind: 'query'; readonly text: string }
  | {
      readonly kind: 'search';
      readonly items: readonly BoxItem[];
      /** What to do to the query, for `editQuery`. */
      readonly edits: readonly Edit[];
      /** What to say about all of it, when it looks like a query and isn't taken for one. */
      readonly notice: string | null;
    };

const FIELD = /^([\p{L}_][\p{L}\p{N}_.\-/@]*):(.*)$/su;
const COMPARISON = /^(>=|<=|>|<)(.*)$/s;
/** `https://…`, `C:\\…` and `C:/…`. */
const ADDRESS = /^(?:[^:]*:\/\/|\p{L}:[\\/])/u;
/** A name and a port, as far as anyone can tell. */
const PORT = /^[0-9]{1,5}$/;
const MAX_NAME = 64;
/** So many names are compared with the known ones; a text with more of them is no search. */
const MAX_LOOKED_UP = 20;
const MAX_NEAR = 3;

/** The values of the level that mean the same, as the server groups them (`levelValues`, T04). */
const LEVELS: readonly (readonly string[])[] = [
  ['critical', 'crit', 'fatal', 'alert', 'emergency'],
  ['error', 'err'],
  ['warn', 'warning'],
  ['info', 'informational', 'notice'],
];

/** The field of the level, for edits; null when the lines have none. */
export const levelField = (known: KnownFields): FieldRef | null =>
  known.level === undefined
    ? null
    : { name: known.level.field, source: known.level.source, parsers: known.level.parsers };

/**
 * The words for a level that mean the same, the one asked for among them. Lines write them in large and small letters,
 * and a sample can miss the rare ones, so ask for them with `anyCase`.
 */
export function levelValues(level: string): readonly string[] {
  const word = level.toLowerCase();
  return LEVELS.find((l) => l.includes(word)) ?? [word];
}

const bare = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** How many letters to change, add, leave out or swap to make `a` of `b`; more than `max` is `max + 1`. */
function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before: number[] = [];
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1];
      let d = Math.min(
        (row[j] ?? 0) + 1,
        (next[j - 1] ?? 0) + 1,
        (row[j - 1] ?? 0) + (same ? 0 : 1),
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d = Math.min(d, (before[j - 2] ?? 0) + 1);
      }
      next.push(d);
    }
    before = row;
    row = next;
  }
  return Math.min(row[b.length] ?? 0, max + 1);
}

/** The known names most like `name`, the nearest first. */
export function nearestNames(name: string, names: readonly string[]): string[] {
  const own = bare(name);
  if (own.length < 3 || name.length > MAX_NAME) return [];
  const max = own.length < 4 ? 0 : Math.min(3, Math.floor(own.length / 4) + 1);
  const scored = [...new Set(names)].flatMap((known) => {
    const other = bare(known);
    if (other.length < 3 || other.length > MAX_NAME) return [];
    const [short, long] = own.length < other.length ? [own, other] : [other, own];
    const d = distance(own, other, max);
    if (d <= max) return [{ known, score: d }];
    // `statuscode` for `status`, `user` for `user_id`, `code` for `status_code`; but not `localhost` for `host`.
    if (
      long.startsWith(short) ||
      known
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .includes(own)
    ) {
      return [{ known, score: max + long.length - short.length }];
    }
    return [];
  });
  return scored
    .sort((a, b) => a.score - b.score)
    .slice(0, MAX_NEAR)
    .map((s) => s.known);
}

/** `s` up to its closing quote, with `\"` and `\\` undone; all of it when it isn't closed yet. `to` is after the quote. */
function quoted(s: string, from: number): { text: string; to: number } {
  let text = '';
  let i = from + 1;
  while (i < s.length) {
    const c = s.charAt(i);
    if (c === '"') return { text, to: i + 1 };
    const next = s.charAt(i + 1);
    if (c === '\\' && (next === '"' || next === '\\')) {
      text += next;
      i += 2;
    } else {
      text += c;
      i++;
    }
  }
  return { text, to: i };
}

interface Word extends Span {
  readonly not: boolean;
  /** The text without the minus and, if all of it was in quotes, without these. */
  readonly text: string;
  readonly quoted: boolean;
  /** What is before the colon; null when the word has none, or is in quotes. */
  readonly name: string | null;
  readonly values: readonly string[];
  /** One of the values, not the first, is a comparison: which of them are alternatives nobody can tell. */
  readonly compares: boolean;
  /** The values as typed. */
  readonly rest: string;
}

const SPACE = /\s/;
const WORD = /\S+/y;

/** The word at `at`. */
function wordAt(s: string, at: number): Word {
  // A minus leaves something out only before a word: `-5`, `--force` and `-` are texts.
  const not = /^-["\p{L}_]/u.test(s.slice(at, at + 3));
  const from = not ? at + 1 : at;
  const plain = { from: at, not, name: null, values: [], compares: false, rest: '' };
  if (s.charAt(from) === '"') {
    const q = quoted(s, from);
    // `"a"b` is no text in quotes; it is taken as it stands.
    if (q.to === s.length || SPACE.test(s.charAt(q.to))) {
      return { ...plain, to: q.to, text: q.text, quoted: true };
    }
  }
  WORD.lastIndex = from;
  const run = WORD.exec(s)?.[0] ?? '';
  const colon = run.slice(0, MAX_NAME + 1).indexOf(':');
  const m = colon < 0 ? null : FIELD.exec(run);
  if (m === null) return { ...plain, to: from + run.length, text: run, quoted: false };
  // The values may have spaces in quotes, so they are read from the whole text.
  const values: string[] = [];
  let compares = false;
  const start = from + colon + 1;
  let i = start;
  while (i < s.length && !SPACE.test(s.charAt(i))) {
    let value: string;
    const q = s.charAt(i) === '"' ? quoted(s, i) : null;
    if (q !== null && (q.to >= s.length || /[\s,]/.test(s.charAt(q.to)))) {
      value = q.text;
      i = q.to;
    } else {
      const begin = i;
      while (i < s.length && !/[\s,]/.test(s.charAt(i))) i++;
      value = s.slice(begin, i);
      compares ||= begin > start && /^[<>]/.test(value);
    }
    if (value !== '' || q !== null) values.push(value);
    if (s.charAt(i) === ',') i++;
  }
  return {
    from: at,
    to: i,
    not,
    text: s.slice(from, i),
    quoted: false,
    name: m[1] ?? '',
    values,
    compares,
    rest: s.slice(start, i),
  };
}

/**
 * The word after a slash that begins the box, when it reads as a filter: `/` is the key to the box, and is typed into it
 * when the box has the focus already. Null for a path such as `/api/v1` or `/api/v1:8080`.
 */
function slashed(s: string, at: number): Word | null {
  if (s.charAt(at) !== '/') return null;
  const w = wordAt(s, at + 1);
  return w.name === null || w.rest === '' || w.rest.startsWith(':') || w.text.includes('/')
    ? null
    : w;
}

/** Finds a field by its name as typed: exactly, else the only one that differs in case or marks (`http.status`). */
function finder(known: KnownFields): (name: string) => KnownField | null {
  const exact = new Map<string, KnownField>();
  const loose = new Map<string, KnownField | null>();
  for (const f of known.fields) {
    // The same name from two sources: the one that more lines have, as the server takes it.
    const other = exact.get(f.name);
    if (other === undefined || f.lines > other.lines) exact.set(f.name, f);
  }
  const key = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '_');
  for (const f of exact.values()) loose.set(key(f.name), loose.has(key(f.name)) ? null : f);
  return (name) => exact.get(name) ?? loose.get(key(name)) ?? null;
}

const refOf = (f: FieldRef): FieldRef => ({ name: f.name, source: f.source, parsers: f.parsers });

/** A fraction in JSON as typed, and as the database writes it: `1.50` is `1.5` there, and `10` may be `10.0`. */
function floatValues(v: string): string[] {
  if (!/^-?[0-9]{1,15}(?:\.[0-9]{1,15})?$/.test(v)) return [v];
  const short = String(Number(v));
  return [v, short.includes('.') ? short : `${short}.0`];
}

const UNIT: Readonly<Partial<Record<KnownField['type'], string>>> = {
  int: 'number',
  float: 'number',
  duration: 'duration',
  bytes: 'bytes',
};

const OPPOSITE = { '>': '<=', '>=': '<', '<': '>=', '<=': '>' } as const;

/** Reads the box. `known` is null while the fields aren't loaded. */
export function readBox(text: string, known: KnownFields | null): BoxReading {
  if (isQuery(text)) return { kind: 'query', text: text.trim() };
  const find = known === null ? null : finder(known);
  const names = known?.fields.map((f) => f.name) ?? [];
  if (known?.level !== undefined) names.push('level');
  const near = new Map<string, string[]>();
  const nearest = (name: string): string[] => {
    let found = near.get(name);
    if (found === undefined) {
      found = near.size < MAX_LOOKED_UP ? nearestNames(name, names) : [];
      if (near.size < MAX_LOOKED_UP) near.set(name, found);
    }
    return found;
  };

  const take = (w: Word): BoxItem => {
    const at = { from: w.from, to: w.to };
    const { name } = w;
    const asText = (
      because: 'address' | 'no-field' | 'no-number' | null,
      like: readonly string[] = [],
    ): BoxItem => ({
      ...at,
      as: 'text',
      text: w.text,
      not: w.not,
      because,
      name: because === 'address' ? null : name,
      near: like,
      complete: known?.complete === true,
    });
    if (name === null || w.quoted) return asText(null);
    if (ADDRESS.test(w.text)) return asText('address');
    // `std::string`, and a word at the end of a clause.
    if (w.rest.startsWith(':') || (known === null && w.rest === '')) return asText(null);
    if (known === null || find === null) return { ...at, as: 'no-fields', name };
    const own = find(name);
    const isLevel =
      known.level !== undefined &&
      (name.toLowerCase() === 'level' ||
        (own?.name === known.level.field && own.source === known.level.source));
    const f = isLevel ? levelField(known) : own;
    if (f === null) {
      const like = w.rest === '' ? [] : nearest(name);
      // `host:8080` is as likely a host as a slip.
      return like.length === 0 || PORT.test(w.rest)
        ? asText('no-field', like)
        : { ...at, as: 'unknown', name, near: like, complete: known.complete };
    }
    const c = COMPARISON.exec(w.rest);
    if (w.values.length === 0 || c?.[2] === '') return { ...at, as: 'no-value', name };
    if (c !== null) {
      const [op, value = ''] = [c[1] as Bound['op'], c[2]];
      const unit = isLevel || own === null ? undefined : UNIT[own.type];
      if (unit === undefined || numberKind(value) !== unit) return asText('no-number');
      if (!w.not) return { ...at, as: 'range', field: refOf(f), bound: { op, value } };
      const instead = `${name}:${OPPOSITE[op]}${value}`;
      return { ...at, as: 'no-range', text: text.slice(w.from, w.to), name, instead };
    }
    if (w.compares) return asText('no-number');
    const values = isLevel
      ? w.values.flatMap(levelValues)
      : own !== null && own.type === 'float' && own.parsers.includes('json')
        ? w.values.flatMap(floatValues)
        : w.values;
    return {
      ...at,
      as: 'field',
      field: refOf(f),
      not: w.not,
      values: [...new Set(values)],
      anyCase: isLevel,
    };
  };

  const items: BoxItem[] = [];
  let i = 0;
  while (i < text.length) {
    if (SPACE.test(text.charAt(i))) {
      i++;
      continue;
    }
    const w = wordAt(text, i);
    const after = items.length === 0 ? slashed(text, i) : null;
    const item = after === null ? null : take(after);
    if (item === null || item.as === 'text') {
      i = Math.max(w.to, i + 1);
      if (item !== null) items.push({ ...item, from: w.from, to: w.to, text: w.text, not: false });
      else if (w.text !== '') items.push(take(w));
    } else {
      items.push({ ...item, from: i });
      i = item.to;
    }
  }
  const looksLikeOne = /^\s*(?:\{|#[^\n]*\n\s*\{)/.test(text);
  return {
    kind: 'search',
    ...settle(items, text),
    notice: looksLikeOne ? tq('textQuery', { selector: '{app="shop"}' }) : null,
  };
}

/** The beginning of a selector, as far as it is typed: `{app="x`, `{app=`, `{ap`, `{` or `{}`. */
const SELECTOR = /^\{\s*(?:$|\}|[A-Za-z_][A-Za-z0-9_]*\s*(?:$|!$|(?:=~|!~|!=|=)\s*(?:$|["`])))/;

/** Whether a text is a query: one that begins as a selector does, or one that counts lines of a selector. */
function isQuery(text: string): boolean {
  const s = text.trim();
  if (s.startsWith('{')) return SELECTOR.test(s);
  const open = s.indexOf('{');
  return open >= 0 && s.indexOf('[', open) > open && readQuery(s).kind === 'metric';
}

/** What a box asks of one field. */
interface Asked {
  readonly field: FieldRef;
  readonly anyCase: boolean;
  readonly items: BoxItem[];
  readonly values: Set<string>;
  readonly not: Set<string>;
  readonly bounds: Bound[];
}

/**
 * The items, those that contradict each other told apart, and one edit for each field and sign: the values of one field
 * are alternatives, to its comparisons too; the comparisons hold together; and what is left out is left out of all.
 */
function settle(
  items: readonly BoxItem[],
  text: string,
): { items: readonly BoxItem[]; edits: readonly Edit[] } {
  const fields = new Map<string, Asked>();
  const has = new Set<string>();
  const hasNot = new Set<string>();
  for (const item of items) {
    if (item.as === 'text') (item.not ? hasNot : has).add(item.text);
    if (item.as !== 'field' && item.as !== 'range') continue;
    const key = `${item.field.source} ${item.field.name}`;
    let f = fields.get(key);
    if (f === undefined) {
      const anyCase = item.as === 'field' && item.anyCase;
      f = { field: item.field, anyCase, items: [], values: new Set(), not: new Set(), bounds: [] };
      fields.set(key, f);
    }
    f.items.push(item);
    if (item.as === 'range') f.bounds.push(item.bound);
    else for (const v of item.values) (item.not ? f.not : f.values).add(v);
  }

  const conflicts = new Set<BoxItem>();
  const edits: Edit[] = [];
  const after: Edit[] = [];
  for (const f of fields.values()) {
    const { field, anyCase } = f;
    const more = anyCase ? { anyCase } : {};
    const bad = new Set<BoxItem>();
    if (!fits(f.bounds)) for (const i of f.items) if (i.as === 'range') bad.add(i);
    // A word of which nothing is left, and the words that left it out.
    const lost = new Set<string>();
    for (const i of f.items) {
      if (i.as !== 'field' || i.not || !i.values.every((v) => f.not.has(v))) continue;
      bad.add(i);
      for (const v of i.values) lost.add(v);
    }
    for (const i of f.items) {
      if (i.as === 'field' && i.not && i.values.some((v) => lost.has(v))) bad.add(i);
    }
    for (const i of bad) conflicts.add(i);
    const good = f.items.filter((i) => !bad.has(i));
    const valuesOf = (not: boolean) => [
      ...new Set(good.flatMap((i) => (i.as === 'field' && i.not === not ? i.values : []))),
    ];
    const not = valuesOf(true);
    const out = new Set(not);
    const values = valuesOf(false).filter((v) => !out.has(v));
    const bounds = good.flatMap((i) => (i.as === 'range' ? [i.bound] : []));
    if (bounds.length > 0) {
      edits.push({ do: 'range', field, bounds, ...(values.length > 0 && { or: values }) });
    } else if (values.length > 0) edits.push({ do: 'only', field, values, ...more });
    // Asked for some values only, all others are out.
    if (not.length > 0 && (bounds.length > 0 || values.length === 0)) {
      after.push({ do: 'not', field, values: not, ...more });
    }
  }
  edits.push(...after);
  for (const item of items) {
    if (item.as === 'text' && has.has(item.text) && hasNot.has(item.text)) conflicts.add(item);
  }
  const only = (of: Set<string>, other: Set<string>) => [...of].filter((v) => !other.has(v));
  const [texts, noTexts] = [only(has, hasNot), only(hasNot, has)];
  if (texts.length > 0) edits.push({ do: 'text', values: texts });
  if (noTexts.length > 0) edits.push({ do: 'text', values: noTexts, not: true });
  return {
    items: items.map((i) =>
      conflicts.has(i)
        ? { from: i.from, to: i.to, as: 'conflict', text: text.slice(i.from, i.to) }
        : i,
    ),
    edits,
  };
}

/** Whether some number is within all the bounds. */
function fits(bounds: readonly Bound[]): boolean {
  let [low, high, open] = [-Infinity, Infinity, false];
  let highOpen = false;
  for (const { op, value } of bounds) {
    const n = amountOf(String(value));
    const strict = op.length === 1;
    if (op.startsWith('>')) {
      if (n > low || (n === low && strict)) [low, open] = [n, strict];
    } else if (n < high || (n === high && strict)) [high, highOpen] = [n, strict];
  }
  return low < high || (low === high && !open && !highOpen);
}

/** What to tell about a word that was not taken as it may have been meant; null when there is nothing to say. */
export function boxNotice(item: BoxItem): string | null {
  switch (item.as) {
    case 'unknown':
      return tq(item.complete ? 'unknownNear' : 'unknownInSample', {
        field: item.name,
        near: oneOf(item.near),
      });
    case 'no-value':
      return tq('valueMissing', { field: item.name });
    case 'no-fields':
      return tq('fieldsMissing', { field: item.name });
    case 'no-range':
      return tq('notRange', { text: item.text, instead: item.instead, field: item.name });
    case 'conflict':
      return tq('conflict', { text: item.text });
    case 'text': {
      const { text, because } = item;
      const field = item.name ?? '';
      if (because === null) return null;
      if (because === 'address') return tq('textAddress', { text });
      if (because === 'no-number') return tq('textNoNumber', { text, field });
      if (item.near.length === 0) return tq('textNoField', { text, field });
      return tq(item.complete ? 'textNear' : 'textNearInSample', {
        text,
        field,
        near: oneOf(item.near),
      });
    }
    default:
      return null;
  }
}

const oneOf = (names: readonly string[]): string =>
  names.length > 1
    ? tq('or', { a: names.slice(0, -1).join(', '), b: names.at(-1) ?? '' })
    : (names[0] ?? '');

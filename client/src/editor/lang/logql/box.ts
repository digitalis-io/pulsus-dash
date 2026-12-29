/**
 * The search box of the log page (T09 §4.10): words, "a text in quotes", `field:value`, `-field:value`, `field:a,b`,
 * `field:>500`, `level:error`, or a whole LogQL query. It says how it took each word, and in doubt searches for the
 * text: a search for the wrong text shows itself, a filter on the wrong field looks like an answer.
 */
import { tq } from '../../../i18n/messages.logQuery';
import type { Bound, Edit, FieldParser, FieldRef, FieldSource } from './edit';
import { numberKind } from './literals';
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
}

export type BoxItem = Span &
  (
    | {
        readonly as: 'text';
        readonly text: string;
        readonly not: boolean;
        /** Why a word with a colon is searched for as text; null for a plain word. */
        readonly because: 'address' | 'no-field' | 'no-number' | null;
        /** The name before the colon, when it is no field or no number. */
        readonly name: string | null;
      }
    | {
        readonly as: 'field';
        readonly field: FieldRef;
        readonly not: boolean;
        readonly values: readonly string[];
      }
    | {
        readonly as: 'range';
        readonly field: FieldRef;
        readonly min?: Bound;
        readonly max?: Bound;
      }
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
  );

export type BoxReading =
  /** The text is a query of its own and takes the place of the one before. */
  | { readonly kind: 'query'; readonly text: string }
  | {
      readonly kind: 'search';
      readonly items: readonly BoxItem[];
      /** What to do to the query, for `editQuery`. */
      readonly edits: readonly Edit[];
    };

const FIELD = /^([\p{L}_][\p{L}\p{N}_.\-/@]*):(.*)$/su;
const COMPARISON = /^(>=|<=|>|<)(.*)$/s;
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

/** The values that lines have for a level: `error` may be written `ERROR` or `err`. As typed when none is known. */
export function levelValues(known: KnownFields, level: string): readonly string[] {
  const lower = level.toLowerCase();
  const alike = LEVELS.find((l) => l.includes(lower)) ?? [lower];
  const values = known.fields.find(
    (f) => f.name === known.level?.field && f.source === known.level.source,
  )?.values;
  const found = values?.map((v) => v.value).filter((v) => alike.includes(v.toLowerCase())) ?? [];
  return found.length > 0 ? found : [level];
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
  const plain = { from: at, not, name: null, values: [], rest: '' };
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
    rest: s.slice(start, i),
  };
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

const UNIT: Readonly<Partial<Record<KnownField['type'], string>>> = {
  int: 'number',
  float: 'number',
  duration: 'duration',
  bytes: 'bytes',
};

function rangeOf(f: KnownField, sign: string, value: string, not: boolean): BoxItem | null {
  if (UNIT[f.type] === undefined || numberKind(value) !== UNIT[f.type]) return null;
  const open = !sign.endsWith('=');
  const at = { from: 0, to: 0, as: 'range', field: refOf(f) } as const;
  // Not above 500 is at most 500.
  return sign.startsWith('>') !== not
    ? { ...at, min: { value, open: open !== not } }
    : { ...at, max: { value, open: open !== not } };
}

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
    const asText = (because: 'address' | 'no-field' | 'no-number' | null): BoxItem => ({
      ...at,
      as: 'text',
      text: w.text,
      not: w.not,
      because,
      name: because === 'address' ? null : w.name,
    });
    const { name } = w;
    if (name === null || w.quoted) return asText(null);
    // `https://…`, and `std::string` with it.
    if (w.rest.startsWith('//')) return asText('address');
    if (w.rest.startsWith(':')) return asText(null);
    if (known === null || find === null) {
      return w.rest === '' ? asText(null) : { ...at, as: 'no-fields', name };
    }
    const level = name.toLowerCase() === 'level' ? levelField(known) : null;
    const f = level === null ? find(name) : null;
    if (level === null && f === null) {
      const like = w.rest === '' ? [] : nearest(name);
      return like.length === 0
        ? asText('no-field')
        : { ...at, as: 'unknown', name, near: like, complete: known.complete };
    }
    if (w.values.length === 0) return { ...at, as: 'no-value', name };
    if (level !== null) {
      const values = [...new Set(w.values.flatMap((v) => levelValues(known, v)))];
      return { ...at, as: 'field', field: level, not: w.not, values };
    }
    if (f === null) return asText('no-field');
    const c = COMPARISON.exec(w.rest);
    if (c !== null) {
      const range = rangeOf(f, c[1] ?? '', c[2] ?? '', w.not);
      if (range !== null) return { ...range, ...at };
      return c[2] === '' ? { ...at, as: 'no-value', name } : asText('no-number');
    }
    return { ...at, as: 'field', field: refOf(f), not: w.not, values: [...new Set(w.values)] };
  };

  const items: BoxItem[] = [];
  let i = 0;
  while (i < text.length) {
    if (SPACE.test(text.charAt(i))) {
      i++;
      continue;
    }
    const w = wordAt(text, i);
    i = Math.max(w.to, i + 1);
    if (w.text !== '') items.push(take(w));
  }
  return { kind: 'search', items, edits: editsOf(items) };
}

/** A text in curly brackets is a query, unless it is a piece of JSON; so is one that counts lines of a selector. */
function isQuery(text: string): boolean {
  const s = text.trim();
  if (!s.startsWith('{')) {
    return /\{[^]*\[/.test(s) && readQuery(s).kind === 'metric';
  }
  if (!/^\{\s*"/.test(s)) return true;
  try {
    JSON.parse(s);
    return false;
  } catch {
    return true;
  }
}

/** One edit for each field and sign, so that `status:500 status:502` asks for either. */
function editsOf(items: readonly BoxItem[]): Edit[] {
  const fields = new Map<string, { field: FieldRef; only: string[]; not: string[] }>();
  const ranges = new Map<string, { field: FieldRef; min?: Bound; max?: Bound }>();
  const has: string[] = [];
  const hasNot: string[] = [];
  for (const item of items) {
    if (item.as === 'text') (item.not ? hasNot : has).push(item.text);
    else if (item.as === 'field') {
      const key = `${item.field.source} ${item.field.name}`;
      const f = fields.get(key) ?? { field: item.field, only: [], not: [] };
      for (const v of item.values) (item.not ? f.not : f.only).push(v);
      fields.set(key, f);
    } else if (item.as === 'range') {
      const key = `${item.field.source} ${item.field.name}`;
      const { min, max } = item;
      ranges.set(key, {
        ...(ranges.get(key) ?? { field: item.field }),
        ...(min && { min }),
        ...(max && { max }),
      });
    }
  }
  const edits: Edit[] = [];
  for (const { field, only } of fields.values()) {
    if (only.length > 0) edits.push({ do: 'only', field, values: only });
  }
  for (const r of ranges.values()) edits.push({ do: 'range', ...r });
  for (const { field, not } of fields.values()) {
    if (not.length > 0) edits.push({ do: 'not', field, values: not });
  }
  if (has.length > 0) edits.push({ do: 'text', values: has });
  if (hasNot.length > 0) edits.push({ do: 'text', values: hasNot, not: true });
  return edits;
}

/** What to tell about a word that was not taken as it may have been meant; null when there is nothing to say. */
export function boxNotice(item: BoxItem): string | null {
  switch (item.as) {
    case 'unknown': {
      const near =
        item.near.length > 1
          ? tq('or', { a: item.near.slice(0, -1).join(', '), b: item.near.at(-1) ?? '' })
          : (item.near[0] ?? '');
      return tq(item.complete ? 'unknownNear' : 'unknownInSample', { field: item.name, near });
    }
    case 'no-value':
      return tq('valueMissing', { field: item.name });
    case 'no-fields':
      return tq('fieldsMissing', { field: item.name });
    case 'text':
      if (item.because === 'address') return tq('textAddress', { text: item.text });
      if (item.because === 'no-number') {
        return tq('textNoNumber', { text: item.text, field: item.name ?? '' });
      }
      return item.because === null
        ? null
        : tq('textNoField', { text: item.text, field: item.name ?? '' });
    default:
      return null;
  }
}

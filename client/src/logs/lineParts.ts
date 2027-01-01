/**
 * The parts of a log line for the eye: names, values, numbers, times, what went wrong, and the words that are looked for. By
 * shape alone, whatever wrote the line (logfmt, JSON, an access log). The parts join back to the line.
 */
import { createContext } from 'react';
import { patternCost, searchable } from '../security/patternCost';

export type PartKind = 'key' | 'value' | 'number' | 'time' | 'bad' | null;
/** The colours that a program gives its text in a terminal, by their number there: red is 1, cyan 6. */
export type Ink = 1 | 2 | 3 | 4 | 5 | 6;

export interface LinePart {
  readonly text: string;
  readonly kind: PartKind;
  /** It is looked for. */
  readonly lit: boolean;
  /** A code for a terminal: it stays in the text, and nobody sees it. */
  readonly code?: true;
  /** What such a code says of plain text. */
  readonly ink?: Ink;
}

/** What is looked for, each in so many letters of a line. */
export type Lit = readonly { readonly find: RegExp; readonly upTo: number }[];

/** What to light in the lines: what a page's query looks for. */
export const LinePartsContext = createContext<{ readonly lit: Lit | null }>({ lit: null });

/** How many letters of a line are in sight; null where all of it is. */
export const LineRoomContext = createContext<number | null>(null);

/** A longer line has parts up to here, and never more of them than this; the rest is plain. */
interface Most {
  readonly text: number;
  readonly parts: number;
  /** With the codes for a terminal, which cost an element each. */
  readonly all: number;
}
/** Of a line that goes on out of sight. */
const IN_SIGHT: Most = { text: 2_000, parts: 40, all: 400 };
/** Of one that is wrapped or printed, so that all of it shows. */
const WHOLE: Most = { text: 8_000, parts: 600, all: 4_000 };
const MOST_MARKS = 40;
/** What is looked for is found in more of it: a text, and a pattern that has repeats. */
const MOST_SEARCHED = 20_000;
const MOST_TRIED = 2_000;

const KINDS = ['time', 'key', 'bad', 'value', 'value', 'bad', 'number'] as const;
// No part may be tried again from each letter of a long run: names have an end, and a quoted text begins at no quote inside one.
const PART = new RegExp(
  [
    /(\b\d{4}([-/])\d\d\2\d\d(?:(?:[T ]| - )\d\d:\d\d(?::\d\d)?(?:[.,]\d+)?)?(?:Z|[+-]\d\d:?\d\d)?|\[\d\d\/\w{3}\/\d{4}[^\]]{0,40}\]|\b\d\d:\d\d:\d\d(?:[.,]\d+)?\b)/,
    /((?<!\\)"(?:[^"\\]|\\.)*"(?=\s{0,9}:)|(?<!\w)[A-Za-z_][\w.-]{0,99}(?==))/,
    // The status of a request that failed, behind the request.
    /((?<=" )5\d\d\b)/,
    /((?<!\\)"(?:[^"\\]|\\.)*")/,
    // An id or an address.
    /(\b(?:[0-9a-f]{8}-[0-9a-f-]{27}|\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?|(?=[0-9a-f]{0,40}\d)(?=\d{0,40}[a-f])[0-9a-f]{8,})\b)/,
    /\b(errors?|failed|failure|fatal|panic|timeout|timed out|refused|denied|exception)\b/,
    /((?<![\w.-])-?\d+(?:\.\d+)?(?:[a-zµ%]{1,3})?(?![\w.]))/,
  ]
    .map((r) => r.source)
    .join('|'),
  'gi',
);
/** The value behind a name. */
const VALUE = /[^\s",;&}\])]+/y;
const NUMBER = /^-?\d+(?:\.\d+)?[a-zµ%]{0,3}$/i;
const DATE = /^\d{4}-\d\d-\d\d/;
const kindOf = (value: string): PartKind =>
  NUMBER.test(value) ? 'number' : DATE.test(value) ? 'time' : 'value';

export interface LitAsk {
  readonly isPattern: boolean;
  readonly anyCase: boolean;
  readonly texts: readonly string[];
}

/**
 * What to look for; null when there is nothing. The source's engine can't explode, the browser's can: a pattern whose work
 * isn't bounded by its shape is left out, and so is one that isn't understood here.
 */
export function litOf(asks: readonly LitAsk[]): Lit | null {
  const all = asks.flatMap((a) =>
    a.texts.flatMap((x) => {
      // What may stand before and after it isn't what is looked for.
      const source = a.isPattern
        ? x.replace(/^(?:\.\*)+|(?<!\\)(?:\.\*)+$/g, '')
        : x.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
      const upTo = a.isPattern ? patternUpTo(source) : MOST_SEARCHED;
      if (source === '' || upTo === 0) return [];
      try {
        return [{ find: new RegExp(source, a.anyCase ? 'gi' : 'g'), upTo }];
      } catch {
        return [];
      }
    }),
  );
  return all.length === 0 ? null : all;
}
/** One without repeats is as quick as a text. */
const patternUpTo = (source: string): number =>
  patternCost(source)?.power === 0
    ? searchable(source, MOST_SEARCHED)
    : searchable(source, MOST_TRIED);

interface Stretch {
  readonly from: number;
  readonly to: number;
  readonly kind: PartKind;
  readonly code?: true;
  readonly ink?: Ink;
}

// eslint-disable-next-line no-control-regex -- the codes of a terminal begin with it
const CODE = /\u001b\[([0-?]*)[ -/]*([@-~])/g;
const INKS: readonly (Ink | undefined)[] = [undefined, 1, 2, 3, 4, 5, 6];

/** The colour after a code: another one, none any more, or as before. */
function inkAfter(args: string, ink: Ink | undefined): Ink | undefined {
  let now = ink;
  const all = args.split(';').map(Number);
  for (const n of all) {
    // Those of a larger palette have no name.
    if (n === 38 || n === 48) return now;
    if (n === 0 || n === 39) now = undefined;
    else if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97)) now = INKS[n % 10];
  }
  return now;
}

/** The parts of `text`, which begins at `start` of its line. */
function read(text: string, start: number, ink: Ink | undefined, most: Most, out: Stretch[]): void {
  const more = ink === undefined ? {} : { ink };
  let at = 0;
  const put = (from: number, to: number, kind: PartKind) => {
    if (from > at) out.push({ from: start + at, to: start + from, kind: null, ...more });
    if (to > from) out.push({ from: start + from, to: start + to, kind });
    at = to;
  };
  PART.lastIndex = 0;
  while (out.length < most.parts) {
    const m = PART.exec(text);
    if (m === null) break;
    // The second group is the sign between the numbers of a date.
    const groups: readonly (string | undefined)[] = [m[1], ...m.slice(3)];
    const kind = KINDS[groups.findIndex((g) => g !== undefined)] ?? null;
    const end = m.index + m[0].length;
    put(m.index, end, kind);
    if (kind !== 'key' || text[end] !== '=' || text[end + 1] === '"') continue;
    VALUE.lastIndex = end + 1;
    const value = VALUE.exec(text)?.[0];
    if (value === undefined) continue;
    put(end + 1, end + 1 + value.length, kindOf(value));
    PART.lastIndex = at;
  }
  put(text.length, text.length, null);
}

function stretchesOf(line: string, most: Most): Stretch[] {
  const out: Stretch[] = [];
  let at = 0;
  let ink: Ink | undefined;
  const upTo = (to: number) => {
    const end = Math.min(to, most.text);
    if (end > at) read(line.slice(at, end), at, ink, most, out);
    const from = Math.max(at, end);
    if (to > from) out.push({ from, to, kind: null, ...(ink === undefined ? {} : { ink }) });
    at = to;
  };
  if (line.includes('\u001b')) {
    for (const m of line.matchAll(CODE)) {
      if (out.length >= most.all) break;
      upTo(m.index);
      at = m.index + m[0].length;
      out.push({ from: m.index, to: at, kind: null, code: true });
      if (m[2] === 'm') ink = inkAfter(m[1] ?? '', ink);
    }
  }
  upTo(line.length);
  return out;
}

export function linePartsOf(
  line: string,
  lit: Lit | null,
  /** All of it shows. */
  isWhole = false,
): readonly LinePart[] {
  const marks: (readonly [number, number])[] = [];
  for (const { find, upTo } of lit ?? []) {
    let n = 0;
    for (const m of line.slice(0, upTo).matchAll(find)) {
      if (m[0] !== '') marks.push([m.index, m.index + m[0].length]);
      if (++n >= MOST_MARKS) break;
    }
  }
  marks.sort((a, b) => a[0] - b[0]);
  const parts: LinePart[] = [];
  let next = 0;
  for (const { from, to, ...how } of stretchesOf(line, isWhole ? WHOLE : IN_SIGHT)) {
    if (how.code === true) {
      parts.push({ text: line.slice(from, to), ...how, lit: false });
      continue;
    }
    let pos = from;
    while (pos < to) {
      while ((marks[next]?.[1] ?? Infinity) <= pos) next++;
      const [a, b] = marks[next] ?? [Infinity, Infinity];
      const isLit = a <= pos;
      const end = Math.min(to, isLit ? b : a);
      parts.push({ text: line.slice(pos, end), ...how, lit: isLit });
      pos = end;
    }
  }
  return parts;
}

/** Letters around what was found, and the most of it that is shown. */
const AROUND = 14;
const MOST_FOUND = 32;

export interface Found {
  readonly before: string;
  readonly lit: string;
  readonly after: string;
}

/** The first that was found, with what is around it, where it begins or ends out of sight; else null. */
export function foundBeyond(parts: readonly LinePart[], room: number): Found | null {
  const seen = parts.filter((p) => p.code !== true);
  const k = seen.findIndex((p) => p.lit);
  if (k < 0) return null;
  let last = k;
  while (seen[last + 1]?.lit === true) last++;
  const text = (from: number, to?: number) =>
    seen
      .slice(from, to)
      .map((p) => p.text)
      .join('');
  const before = text(0, k);
  const lit = text(k, last + 1);
  if (before.length + Math.min(lit.length, MOST_FOUND) <= room) return null;
  return {
    before: before.slice(-AROUND),
    lit: lit.slice(0, MOST_FOUND),
    after: lit.length > MOST_FOUND ? '' : text(last + 1).slice(0, AROUND),
  };
}

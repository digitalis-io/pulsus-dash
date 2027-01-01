/**
 * The parts of a log line for the eye: names, values, numbers, times, what went wrong, and the words that are looked for. By
 * shape alone, whatever wrote the line (logfmt, JSON, an access log). The parts join back to the line.
 */
import { createContext } from 'react';

export type PartKind = 'key' | 'value' | 'number' | 'time' | 'bad' | null;

export interface LinePart {
  readonly text: string;
  readonly kind: PartKind;
  /** It is looked for. */
  readonly lit: boolean;
}

/** What to light in the lines; null where lines have no parts. */
export const LinePartsContext = createContext<{ readonly lit: RegExp | null } | null>(null);

/** A longer line has parts up to here, and never more of them than this; the rest is plain. */
const MOST_TEXT = 2_000;
const MOST_PARTS = 40;

const KINDS = ['time', 'key', 'bad', 'value', 'value', 'bad', 'number'] as const;
const PART = new RegExp(
  [
    /(\b\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d)?(?:[.,]\d+)?)?(?:Z|[+-]\d\d:?\d\d)?|\[\d\d\/\w{3}\/\d{4}[^\]]*\])/,
    /("(?:[^"\\]|\\.)*"(?=\s*:)|[A-Za-z_][\w.-]*(?==))/,
    // The status of a request that failed, behind the request.
    /((?<=" )5\d\d\b)/,
    /("(?:[^"\\]|\\.)*")/,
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

/** One expression for all the texts; null when there is none, or one that isn't understood here. */
export function litOf(asks: readonly LitAsk[]): RegExp | null {
  const sources = asks.flatMap((a) =>
    a.texts
      .filter((x) => x !== '')
      .map((x) => {
        const source = a.isPattern ? `(?:${x})` : x.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
        return { source, flag: a.anyCase ? 'i' : '' };
      }),
  );
  if (sources.length === 0) return null;
  const isMixed = new Set(sources.map((s) => s.flag)).size > 1;
  try {
    return new RegExp(
      sources.map((s) => (isMixed && s.flag === 'i' ? `(?i:${s.source})` : s.source)).join('|'),
      isMixed ? 'g' : `g${sources[0]?.flag ?? ''}`,
    );
  } catch {
    return null;
  }
}

interface Stretch {
  readonly from: number;
  readonly to: number;
  readonly kind: PartKind;
}

function kindsOf(line: string): Stretch[] {
  const head = line.slice(0, MOST_TEXT);
  const out: Stretch[] = [];
  let at = 0;
  const put = (from: number, to: number, kind: PartKind) => {
    if (from > at) out.push({ from: at, to: from, kind: null });
    if (to > from) out.push({ from, to, kind });
    at = to;
  };
  PART.lastIndex = 0;
  for (let m = PART.exec(head); m !== null && out.length < MOST_PARTS; m = PART.exec(head)) {
    const kind = KINDS[m.slice(1).findIndex((g: string | undefined) => g !== undefined)] ?? null;
    const end = m.index + m[0].length;
    put(m.index, end, kind);
    if (kind !== 'key' || head[end] !== '=' || head[end + 1] === '"') continue;
    VALUE.lastIndex = end + 1;
    const value = VALUE.exec(head)?.[0];
    if (value === undefined) continue;
    put(end + 1, end + 1 + value.length, kindOf(value));
    PART.lastIndex = at;
  }
  if (at < line.length) out.push({ from: at, to: line.length, kind: null });
  return out;
}

export function linePartsOf(line: string, lit: RegExp | null): readonly LinePart[] {
  const marks: (readonly [number, number])[] = [];
  if (lit !== null) {
    for (const m of line.slice(0, MOST_TEXT).matchAll(lit)) {
      if (m[0] !== '') marks.push([m.index, m.index + m[0].length]);
      if (marks.length >= MOST_PARTS) break;
    }
  }
  const parts: LinePart[] = [];
  let next = 0;
  for (const { from, to, kind } of kindsOf(line)) {
    let pos = from;
    while (pos < to) {
      while ((marks[next]?.[1] ?? Infinity) <= pos) next++;
      const [a, b] = marks[next] ?? [Infinity, Infinity];
      const isLit = a <= pos;
      const end = Math.min(to, isLit ? b : a);
      parts.push({ text: line.slice(pos, end), kind, lit: isLit });
      pos = end;
    }
  }
  return parts;
}

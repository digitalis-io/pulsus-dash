/**
 * The values of a LogQL text (T09 §4.10): strings read and written, numbers, and the lists that a pattern such as
 * `a|b` stands for. Strings are written as the server writes them (`encodeDQ` in
 * `server/internal/pulsusdb/logs/substitute.go`), so that a filter made here and one made there are the same text.
 */
import { scanAt } from './lexer';

export { listOf, listPattern, quote, unquote } from '../strings';

/** Before a pattern: large and small letters are the same. */
export const ANY_CASE = '(?i)';

const REPEAT = /\{([0-9]+)(,[0-9]*)?\}/y;
const GROUP_HEAD = /\?(?:P?<[A-Za-z0-9_]+>|[a-zA-Z-]*(:|(?=\))))/y;

/** Whether a pattern matches the empty text, in one pass. A pattern that is no pattern may give either answer. */
export function matchesEmpty(pattern: string): boolean {
  // For each open bracket: whether an alternative before matches it, whether this one still can, and its last item.
  interface Level {
    any: boolean;
    all: boolean;
    last: boolean;
  }
  const level = (): Level => ({ any: false, all: true, last: true });
  let at = level();
  const outer: Level[] = [];
  // Whether the last character was a quantifier: a `?` after one only makes it lazy.
  let quantified = false;
  const item = (empty: boolean) => {
    at.all &&= at.last;
    at.last = empty;
  };
  const result = () => at.any || (at.all && at.last);
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern.charAt(i);
    const lazy = c === '?' && quantified;
    quantified = false;
    if (lazy) continue;
    if (c === '\\') item(/[AzB]/.test(pattern.charAt(++i)));
    else if (c === '(') {
      outer.push(at);
      at = level();
      GROUP_HEAD.lastIndex = i + 1;
      if (GROUP_HEAD.test(pattern)) i = GROUP_HEAD.lastIndex - 1;
    } else if (c === ')') {
      const empty = result();
      at = outer.pop() ?? level();
      item(empty);
    } else if (c === '|') {
      const any = result();
      at = level();
      at.any = any;
    } else if (c === '*' || c === '?' || c === '+') {
      if (c !== '+') at.last = true;
      quantified = true;
    } else if (c === '[') {
      let j = i + 1;
      if (pattern.charAt(j) === '^') j++;
      if (pattern.charAt(j) === ']') j++;
      while (j < pattern.length && pattern.charAt(j) !== ']')
        j += pattern.charAt(j) === '\\' ? 2 : 1;
      i = j;
      item(false);
    } else if (c === '{') {
      REPEAT.lastIndex = i;
      const m = REPEAT.exec(pattern);
      if (m === null) item(false);
      else {
        if (Number(m[1]) === 0) at.last = true;
        quantified = true;
        i = REPEAT.lastIndex - 1;
      }
    } else item(c === '^' || c === '$');
  }
  while (outer.length > 0) {
    const empty = result();
    at = outer.pop() ?? level();
    item(empty);
  }
  return result();
}

export type NumberKind = 'number' | 'duration' | 'bytes';

/** What a text is as a number of a query, such as `500`, `1.5s` or `10KB`; null when it is none. The database takes no negative ones. */
export function numberKind(s: string): NumberKind | null {
  if (s === '') return null;
  const t = scanAt(s, 0, false);
  if (t.to !== s.length) return null;
  return t.kind === 'number' || t.kind === 'duration' || t.kind === 'bytes' ? t.kind : null;
}

/** `n` as a query writes it, without an exponent; null for one it can't hold. */
export function numberText(n: number): string | null {
  if (!Number.isFinite(n) || n < 0) return null;
  const s = String(n);
  if (!s.includes('e')) return s;
  if (n >= 1) return BigInt(n).toString();
  const [digits = '', exponent = ''] = s.split('e-');
  return `0.${'0'.repeat(Number(exponent) - 1)}${digits.replace('.', '')}`;
}

const UNITS: Readonly<Record<string, number>> = {
  ns: 1e-9,
  us: 1e-6,
  µs: 1e-6,
  ms: 1e-3,
  s: 1,
  m: 60,
  h: 3600,
  d: 86_400,
  w: 604_800,
  y: 31_536_000,
};

/** The size of a number of a query, to compare it with others of its kind. */
export function amountOf(s: string): number {
  const kind = numberKind(s);
  if (kind === 'duration') {
    let sum = 0;
    for (const [, n, unit] of s.matchAll(/([0-9.]+)([a-zµ]+)/g))
      sum += Number(n) * (UNITS[unit ?? ''] ?? 0);
    return sum;
  }
  if (kind === 'bytes') {
    const [, n, prefix = '', binary] = /^([0-9.]+)([a-z]?)(i?)b$/i.exec(s) ?? [];
    return Number(n) * (binary ? 1024 : 1000) ** ' KMGTPE'.indexOf(prefix.toUpperCase() || ' ');
  }
  return kind === null ? NaN : Number(s);
}

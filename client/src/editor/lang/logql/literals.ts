/**
 * The values of a LogQL text (T09 §4.10): strings read and written, numbers, and the lists that a pattern such as
 * `a|b` stands for. Strings are written as the server writes them (`encodeDQ` in
 * `server/internal/pulsusdb/logs/substitute.go`), so that a filter made here and one made there are the same text.
 */
import { scanAt } from './lexer';

const NAMED: Readonly<Record<string, string>> = {
  a: '\u0007',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  '"': '"',
};
const NAME_OF = new Map(Object.entries(NAMED).map(([name, c]) => [c, name]));

// `$name` and `${name}` are variables to the server, in strings too, so their `$` is escaped.
// eslint-disable-next-line no-control-regex -- the control characters are what is escaped
const ESCAPED = /["\\\u0000-\u001f\u007f]|\$(?=[A-Za-z_{])/g;

/** `v` as a string of a query. */
export const quote = (v: string): string =>
  `"${v.replace(ESCAPED, (c) => {
    const name = NAME_OF.get(c);
    return name === undefined
      ? `\\x${(c.codePointAt(0) ?? 0).toString(16).padStart(2, '0')}`
      : `\\${name}`;
  })}"`;

const ESCAPE =
  /\\(?:([abfnrtv\\"])|([0-3][0-7]{2})|x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|)/g;

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** What a closed string token of a query says; null when it has an escape that the database refuses. */
export function unquote(token: string): string | null {
  const body = token.slice(1, -1);
  if (token.startsWith('`') || !body.includes('\\')) return body;
  // `\x` and octal escapes are bytes, and several of them can be one character.
  const bytes: number[] = [];
  let out = '';
  let from = 0;
  /** Adds the bytes read so far; false when they are no text. */
  const flush = (): boolean => {
    if (bytes.length === 0) return true;
    try {
      out += UTF8.decode(Uint8Array.from(bytes));
    } catch {
      return false;
    }
    bytes.length = 0;
    return true;
  };
  for (const m of body.matchAll(ESCAPE)) {
    if (m.index > from) {
      if (!flush()) return null;
      out += body.slice(from, m.index);
    }
    from = m.index + m[0].length;
    const [, name, octal, hex, short, long] = m;
    const byte = octal === undefined ? hex : Number.parseInt(octal, 8).toString(16);
    const point = short ?? long;
    if (byte !== undefined) bytes.push(Number.parseInt(byte, 16));
    else {
      if (!flush()) return null;
      const n = Number.parseInt(point ?? '', 16);
      if (name !== undefined) out += NAMED[name] ?? '';
      else if (n <= 0x10ffff && (n < 0xd800 || n > 0xdfff)) out += String.fromCodePoint(n);
      else return null;
    }
  }
  return flush() ? out + body.slice(from) : null;
}

/** Before a pattern: large and small letters are the same. */
export const ANY_CASE = '(?i)';

/** `values` as one pattern that matches exactly them. */
export const listPattern = (values: readonly string[]): string =>
  values.map((v) => v.replace(/[\\.+*?()|[\]{}^$]/g, '\\$&')).join('|');

/** The values that a pattern lists, such as `a|b\.c`; null when it matches others too. */
export function listOf(pattern: string): string[] | null {
  const out: string[] = [];
  let value = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern.charAt(i);
    if (c === '|') {
      out.push(value);
      value = '';
    } else if (c === '\\') {
      const next = pattern.charAt(++i);
      if (!/^[!-/:-@[-`{-~]$/.test(next)) return null;
      value += next;
    } else if ('.+*?()[]{}^$'.includes(c)) return null;
    else value += c;
  }
  out.push(value);
  return out;
}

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

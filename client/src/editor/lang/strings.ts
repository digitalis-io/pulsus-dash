/**
 * Strings of the query languages, and the lists that a pattern such as `a|b` stands for. Both languages write strings
 * the same way. They are written as the server writes them (`encodeDQ` in
 * `server/internal/pulsusdb/logs/substitute.go`), so that a filter made here and one made there are the same text.
 */
const NAMED: Readonly<Record<string, string>> = {
  a: '\u0007',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
};
const NAME_OF = new Map(Object.entries(NAMED).map(([name, c]) => [c, name]));

// `$name` and `${name}` are variables to the server, in strings too, so their `$` is escaped.
// eslint-disable-next-line no-control-regex -- the control characters are what is escaped
const ESCAPED = /["'\\\u0000-\u001f\u007f]|\$(?=[A-Za-z_{])/g;

/** `v` as a string of a query, between quotes of this kind. */
export const quoteWith = (mark: '"' | "'", v: string): string =>
  `${mark}${v.replace(ESCAPED, (c) => {
    if (c === '"' || c === "'") return c === mark ? `\\${c}` : c;
    const name = NAME_OF.get(c);
    return name === undefined
      ? `\\x${(c.codePointAt(0) ?? 0).toString(16).padStart(2, '0')}`
      : `\\${name}`;
  })}${mark}`;

/** `v` as a string of a query. */
export const quote = (v: string): string => quoteWith('"', v);

const ESCAPE =
  /\\(?:([abfnrtv\\"'])|([0-3][0-7]{2})|x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|)/g;

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** What a closed string token of a query says; null when it has an escape that the database refuses. */
export function unquote(token: string): string | null {
  const mark = token.charAt(0);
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
      if (name === '"' || name === "'") {
        if (name !== mark) return null;
        out += name;
      } else if (name !== undefined) out += NAMED[name] ?? '';
      else if (n <= 0x10ffff && (n < 0xd800 || n > 0xdfff)) out += String.fromCodePoint(n);
      else return null;
    }
  }
  return flush() ? out + body.slice(from) : null;
}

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

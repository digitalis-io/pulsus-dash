import type { QueryLang } from '../api/types';
import { isRec } from './json';
import { scan } from './refs';

/**
 * Links and other texts of a source file without what gives access (#888; review of A2): the report is stored for
 * good, and everyone who can open the board reads it.
 */
export interface SafeText {
  readonly text: string;
  /** Whether a user, a password or a value with the name of a credential was taken out. */
  readonly secret: boolean;
}

const GONE = '…';
/** What the name of a credential can hold; a space stands for any separator or none. */
const PARTS = [
  ...['token', 'secret', 'passw', 'pwd', 'passphrase', 'api key', 'access key'],
  ...['private key', 'auth', 'credential', 'signature', 'session', 'jwt', 'bearer', 'cookie'],
];
/** Names of a credential that are common in other words. */
const WHOLE = ['key', 'sig', 'sid', 'code', 'pass', 'user', 'username'];
/** The one list that both `scrub` and `mayHoldSecret` go by. */
export const CREDENTIAL_NAMES: readonly string[] = [...PARTS, ...WHOLE];
const CREDENTIAL = new RegExp(
  `${PARTS.join('|').replaceAll(' ', '[-_.]?')}|^(?:${WHOLE.join('|')})$`,
  'i',
);

/** A link's address: no user, no values of its query, no fragment. Their names stay. */
export function safeLink(url: string): SafeText {
  const user = url.replace(
    /^([A-Za-z][A-Za-z0-9+.-]*:)?([\\/]{2})[^\\/?#]*@/,
    (_w, a?: string, b?: string) => `${a ?? ''}${b ?? ''}`,
  );
  let secret = user !== url;
  const hash = user.indexOf('#');
  const main = hash < 0 ? user : user.slice(0, hash);
  const at = main.indexOf('?');
  const end = hash < 0 ? '' : hash === user.length - 1 ? '#' : `#${GONE}`;
  if (at < 0) return { text: `${main}${end}`, secret };
  const query = main
    .slice(at + 1)
    .split('&')
    .map((m) => {
      const eq = m.indexOf('=');
      if (eq < 0) return m === '' ? '' : GONE;
      const name = m.slice(0, eq);
      if (eq === m.length - 1) return m;
      if (CREDENTIAL.test(name)) secret = true;
      return `${name}=${GONE}`;
    })
    .join('&');
  return { text: `${main.slice(0, at)}?${query}${end}`, secret };
}

/** A text with its links' users, and values with the name of a credential, taken out. The rest stays as it is. */
export function scrub(s: string): SafeText {
  let secret = false;
  const text = s
    .replace(/:\/\/[^\s/?#"'<>]*@/g, () => {
      secret = true;
      return '://';
    })
    .replace(
      /([?&;#])([\w.-]{1,100})=([^\s&;#"'<>)\]]+)/g,
      (w, sep: string, name: string, value: string) => {
        if (!CREDENTIAL.test(name) || value === GONE) return w;
        secret = true;
        return `${sep}${name}=${GONE}`;
      },
    );
  return { text, secret };
}

/**
 * What a text with a credential in it may say, without separators: the names above but `auth`, which many words hold,
 * and what only a text says.
 */
const SIGNS = new RegExp(
  [
    ...PARTS.filter((x) => x !== 'auth').map((x) => x.replaceAll(' ', '')),
    ...['authoriz', 'authentic', 'basic', 'identifiedby'],
  ].join('|'),
);
/** A name before a value: `key=x`, `"key" : "x"`, `key => 'x'`. */
const NAMED = /([\w.-]{1,100})[\\"'`\]]{0,8}\s{0,20}(?:=|:)/g;

/** `s` without the escapes of JSON, of strings and of addresses, in which a word can hide. */
function unescaped(s: string): string {
  const point = (_w: string, a?: string, b?: string, c?: string, d?: string): string => {
    const n = Number.parseInt(a ?? b ?? c ?? d ?? '', 16);
    return n <= 0x10ffff ? String.fromCodePoint(n) : '';
  };
  return s.replace(
    /\\+u(?:\{([0-9a-fA-F]{1,6})\}|([0-9a-fA-F]{4}))|\\+x([0-9a-fA-F]{2})|%([0-9a-fA-F]{2})/g,
    point,
  );
}

/** A run of characters that hardly is a word: letters with digits, or of mixed case, long enough for a key. */
const random = (s: string): boolean =>
  (s.match(/[A-Za-z0-9+/_=-]{20,}/g) ?? []).some(
    (x) =>
      /[A-Za-z]/.test(x) && (/\d/.test(x) || (/[a-z][A-Z].*[a-z][A-Z]/.test(x) && x.length >= 24)),
  );

/** A longer text is no query that somebody would look up. */
const MAX_FOREIGN = 65_536;

/**
 * Whether a text in a language that doesn't run here may hold a credential. Nobody can parse it, so nothing is cut
 * out of it: with any sign the whole text is left out. A false alarm only costs a text that someone can look up.
 */
export function mayHoldSecret(s: string): boolean {
  if (s.length > MAX_FOREIGN) return true;
  return [s, unescaped(s), unescaped(unescaped(s))].some(
    (x) =>
      scrub(x).secret ||
      [...x.matchAll(NAMED)].some((m) => CREDENTIAL.test(m[1] ?? '')) ||
      SIGNS.test(x.toLowerCase().replace(/[^a-z]/g, '')) ||
      /:\/\/[^\s/]*@/.test(x) ||
      /(^|\s)-{1,2}(u|user)\b/.test(x) ||
      random(x),
  );
}

/** A credential in a string or comment of a query: a link's user is cut out, and all from a credential's value on. */
function cut(body: string): string {
  const s = body.replace(/:\/\/[^\s/?#"'<>]*@/g, '://');
  const at = [
    ...[...s.matchAll(/(?:^|[?&;#])([\w.-]{1,100})=/g)]
      .filter((m) => m[0] !== `${m[1] ?? ''}=` && CREDENTIAL.test(m[1] ?? ''))
      .map((m) => m.index + m[0].length),
    ...[...s.matchAll(/authorization\W{0,3}[:=]\s*/gi)].map((m) => m.index + m[0].length),
    ...[...s.matchAll(/\b(?:bearer|basic)\s+(?=[\w.~+/=-]{16})/gi)].map(
      (m) => m.index + m[0].length,
    ),
  ].filter((i) => i < s.length);
  return at.length === 0 ? s : `${s.slice(0, Math.min(...at))}${GONE}`;
}

/** A query of metrics or logs without the credentials in its strings and comments; matchers stay. */
export function scrubQuery(s: string, lang: QueryLang): SafeText {
  let out = '';
  let from = 0;
  for (const [a, b] of scan(s, lang).skipped) {
    const quote = s.charAt(a);
    const closed = quote !== '#' && b - 1 > a && s[b - 1] === quote;
    const [start, end] = [a + 1, closed ? b - 1 : b];
    // The mark of a comment can be the one before a name.
    const body = quote === '#' ? cut(`#${s.slice(start, end)}`).slice(1) : cut(s.slice(start, end));
    out += s.slice(from, start) + body;
    from = end;
  }
  out += s.slice(from);
  return { text: out, secret: out !== s };
}

/** `v` with every text in it as `scrub` leaves it; the same value when nothing goes. */
export function scrubAll<T>(v: T): { readonly value: T; readonly secret: boolean } {
  let secret = false;
  const walk = (x: unknown): unknown => {
    if (typeof x === 'string') {
      const got = scrub(x);
      secret ||= got.secret;
      return got.secret ? got.text : x;
    }
    if (Array.isArray(x)) {
      const out = x.map(walk);
      return out.some((y, i) => y !== x[i]) ? out : x;
    }
    if (!isRec(x)) return x;
    const entries = Object.entries(x).map(([k, y]): [string, unknown] => [k, walk(y)]);
    return entries.some(([k, y]) => y !== x[k]) ? Object.fromEntries(entries) : x;
  };
  const value = walk(v) as T;
  return { value, secret };
}

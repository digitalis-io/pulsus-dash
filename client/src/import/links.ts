import { isRec } from './json';

/**
 * Links and other texts of a source file without what gives access (#888; review of A2): the report is stored for good, and everyone
 * who can open the board reads it.
 */
export interface SafeText {
  readonly text: string;
  /** Whether a user, a password or a value with the name of a credential was taken out. */
  readonly secret: boolean;
}

const GONE = '…';
/** Names of query members that hold a credential. */
const CREDENTIAL =
  /token|secret|passw|pwd|passphrase|api[-_.]?key|access[-_.]?key|private[-_.]?key|auth|credential|signature|session|jwt|bearer|cookie|^(?:key|sig|sid|code|pass|user|username)$/i;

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

/** `password = "x"`, `"token": 'x'`, `Authorization: Basic x`: a value after a name. */
const NAMED_VALUE =
  /(["']?)([\w.-]{1,100})\1(\s{0,20}[:=]\s{0,20})("(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|(?:(?:Bearer|Basic|Digest|Token)\s{1,20})?[^\s,;&)}\]"']+)/gi;
/** `{"key": "X-Api-Key", "value": "x"}`: a header or a parameter as a pair. */
const PAIR =
  /("(?:key|name)"\s{0,20}:\s{0,20}"([^"\\]{1,100})"\s{0,20},\s{0,20}"value"\s{0,20}:\s{0,20})"(?:[^"\\]|\\.)*"?/gi;
const SCHEME = /\b(Bearer|Basic|Digest)\s{1,20}[^\s"',;)}\]]+/gi;

/**
 * The text of a query in a language that doesn't run here, which nobody can parse: every value after a name of a
 * credential goes too. In a query that runs `secret="x"` is a matcher, so it only gets `scrub`.
 */
export function scrubForeign(s: string): SafeText {
  const first = scrub(s);
  let { secret } = first;
  const text = first.text
    .replace(PAIR, (w, head: string, name: string) => {
      if (!CREDENTIAL.test(name)) return w;
      secret = true;
      return `${head}"${GONE}"`;
    })
    .replace(NAMED_VALUE, (w, quote: string, name: string, sign: string, value: string) => {
      // `"key":"X"` names the pair above; `…` is gone already.
      if (!CREDENTIAL.test(name) || /^key$/i.test(name) || value.includes(GONE)) return w;
      secret = true;
      const q = /^["']/.exec(value)?.[0] ?? '';
      return `${quote}${name}${quote}${sign}${q}${GONE}${q}`;
    })
    .replace(SCHEME, (w, scheme: string) => {
      if (w.includes(GONE)) return w;
      secret = true;
      return `${scheme} ${GONE}`;
    });
  return { text, secret };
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

/**
 * Links of a source file without what gives access (#888; review of A2): the report is stored for good, and everyone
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

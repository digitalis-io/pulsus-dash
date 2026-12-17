/**
 * The query hash of a rule's link to a board panel (T16-032, #524 Part A): the closure of the
 * link's refs (each ref plus, transitively, the refs its expression names), its canonical JSON
 * (RFC 8785) sorted by ref, each `{lang, ref, text}` with `text` byte-exact, and its SHA-256.
 * Legend names, the visualisation, variables and filters are not part of it. The Go mirror is
 * `server/internal/alertlinks`; both read `wire/fixtures/alert-links/hash.json`. Link states
 * (T16 Table 4.17a) are #579.
 */
import { referencedRefs } from '../../boards/panelQueries';
import { sha256Hex } from './sha256';

/** One ref of a rule or a panel. */
export interface HashQuery {
  readonly ref: string;
  readonly lang: string;
  readonly text: string;
}

/** `refs` and the refs their expressions name, transitively, sorted by ref; throws on a missing ref. */
export function closure(qs: readonly HashQuery[], refs: readonly string[]): HashQuery[] {
  const byRef = new Map<string, HashQuery>();
  for (const q of qs)
    if (!byRef.has(q.ref)) byRef.set(q.ref, { ref: q.ref, lang: q.lang, text: q.text });
  const seen = new Set<string>();
  const todo = [...refs];
  const out: HashQuery[] = [];
  for (let r = todo.pop(); r !== undefined; r = todo.pop()) {
    if (seen.has(r)) continue;
    seen.add(r);
    const q = byRef.get(r);
    if (q === undefined) throw new Error(`alert link: missing ref ${r}`);
    out.push(q);
    if (q.lang === 'expression') todo.push(...referencedRefs(q.text));
  }
  return out.sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

const SHORT: Readonly<Record<string, string>> = {
  '"': '\\"',
  '\\': '\\\\',
  '\b': '\\b',
  '\f': '\\f',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
};

/** The characters RFC 8785 escapes: `"`, `\` and U+0000–001F. */
// eslint-disable-next-line no-control-regex -- the control characters are the ones escaped
const ESCAPED = /["\\\u0000-\u001f]/g;

function jcsString(s: string): string {
  return `"${s.replace(ESCAPED, (ch) => SHORT[ch] ?? `\\u00${ch.charCodeAt(0).toString(16).padStart(2, '0')}`)}"`;
}

/** The RFC 8785 JSON of `qs` in order: `[{"lang":…,"ref":…,"text":…},…]`. */
export function jcs(qs: readonly HashQuery[]): string {
  return `[${qs.map((q) => `{"lang":${jcsString(q.lang)},"ref":${jcsString(q.ref)},"text":${jcsString(q.text)}}`).join(',')}]`;
}

/** `"sha256:"` + the hex SHA-256 of the canonical closure of `refs`; throws on a missing ref. */
export function queryHash(qs: readonly HashQuery[], refs: readonly string[]): string {
  return `sha256:${sha256Hex(new TextEncoder().encode(jcs(closure(qs, refs))))}`;
}

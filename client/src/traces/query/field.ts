/**
 * What a condition of a trace query is about: an attribute in its scope, or something every step has by definition. No
 * attribute is known by its name (SRF-085).
 */
import type { TraceAttribute, TraceScope } from '../../api/traces';
import type { TraceToken } from '../../editor/lang/traceql/lexer';
import { lexTraceQL } from '../../editor/lang/traceql/lexer';
import { quote, unquote } from '../../editor/lang/strings';
import { KINDS, STATUSES, type Value, type ValueType } from './value';

/** What a step, or its request, has by definition. */
export type Intrinsic =
  | 'name'
  | 'kind'
  | 'status'
  | 'statusMessage'
  | 'duration'
  | 'trace:duration'
  | 'trace:id'
  | 'span:id'
  | 'span:parentID'
  | 'rootName';

/** `any`: written without a scope, so on the step or else on its resource. */
export type Field =
  { readonly scope: TraceScope | 'any'; readonly key: string } | { readonly intrinsic: Intrinsic };

/** The other ways to write them. */
const ALIASES: Readonly<Record<string, Intrinsic>> = {
  'span:name': 'name',
  'span:kind': 'kind',
  'span:status': 'status',
  'span:statusMessage': 'statusMessage',
  'span:duration': 'duration',
  traceDuration: 'trace:duration',
  'trace:rootName': 'rootName',
};

const TYPES: Readonly<Record<Intrinsic, ValueType>> = {
  name: 'string',
  kind: 'keyword',
  status: 'keyword',
  statusMessage: 'string',
  duration: 'duration',
  'trace:duration': 'duration',
  'trace:id': 'string',
  'span:id': 'string',
  'span:parentID': 'string',
  rootName: 'string',
};

/** How a query writes each scope. That of the instrumentation has another name in the API. */
const WRITTEN: Readonly<Record<TraceScope | 'any', string>> = {
  resource: 'resource',
  span: 'span',
  event: 'event',
  scope: 'instrumentation',
  any: '',
};
const SCOPES = Object.keys(WRITTEN) as (TraceScope | 'any')[];

/** A key that is read without quotes. */
const BARE = /^[A-Za-z_][\w.\-/]*$/;
/** One that is written without them: what every reader of the language takes. */
const PLAIN = /^[A-Za-z_]\w*(?:\.\w+)*$/;

export const sameField = (a: Field, b: Field): boolean =>
  'intrinsic' in a
    ? 'intrinsic' in b && a.intrinsic === b.intrinsic
    : 'key' in b && a.key === b.key && a.scope === b.scope;

/** The field as a query writes it: `resource."a b"`, `name`; null for a key that can't be written. */
export function fieldText(f: Field): string | null {
  if ('intrinsic' in f) return f.intrinsic;
  if (f.key === '' || /\p{Surrogate}/u.test(f.key)) return null;
  return `${WRITTEN[f.scope]}.${PLAIN.test(f.key) ? f.key : quote(f.key)}`;
}

/** Whether steps can be told apart by it: what the API takes as `by` and `split`. */
export const isAttribute = (f: Field): f is TraceAttribute =>
  'intrinsic' in f ? ['name', 'kind', 'status'].includes(f.intrinsic) : f.scope !== 'any';

/** Whether the source compares the field with such a value; null is "has none", which only an attribute can. */
export function takes(f: Field, v: Value | null): boolean {
  if (!('intrinsic' in f)) return v === null || !['keyword', 'duration'].includes(v.type);
  if (v?.type !== TYPES[f.intrinsic]) return false;
  return v.type !== 'keyword' || (f.intrinsic === 'status' ? STATUSES : KINDS).includes(v.value);
}

/** Whether the field has text, as a pattern needs. An attribute may. */
export const takesText = (f: Field): boolean =>
  !('intrinsic' in f) || TYPES[f.intrinsic] === 'string';

/** Whether the field can be above or below something. An attribute may. */
export const takesSize = (f: Field): boolean =>
  !('intrinsic' in f) || TYPES[f.intrinsic] === 'duration';

/** `$name` or `${name}` in a string as written: the server puts something else in its place. */
export const hasVariable = (literal: string): boolean =>
  /\$[A-Za-z_{]/.test(literal.startsWith('`') ? literal : literal.replace(/\\[^]/g, '  '));

/** The field that begins at token `i` of a text without spaces between, and the token after it; null: none is read. */
export function fieldAt(
  text: string,
  tokens: readonly TraceToken[],
  i: number,
): { readonly field: Field; readonly next: number } | null {
  const t = tokens[i];
  if (t?.kind !== 'ident') return null;
  const word = text.slice(t.from, t.to);
  const dot = word.indexOf('.');
  if (dot < 0) {
    if (Object.hasOwn(TYPES, word)) return { field: { intrinsic: word as Intrinsic }, next: i + 1 };
    const intrinsic = Object.hasOwn(ALIASES, word) ? ALIASES[word] : undefined;
    return intrinsic === undefined ? null : { field: { intrinsic }, next: i + 1 };
  }
  const before = word.slice(0, dot);
  // `scope.x` can only mean this, though the source refuses it.
  const scope = before === 'scope' ? before : SCOPES.find((s) => WRITTEN[s] === before);
  if (scope === undefined) return null;
  const bare = word.slice(dot + 1);
  const made = (key: string, next: number) => ({
    field: { scope, key },
    next,
  });
  if (bare !== '') return BARE.test(bare) ? made(bare, i + 1) : null;
  const q = tokens[i + 1];
  if (q?.kind !== 'string' || !q.closed || q.from !== t.to || text[q.from] !== '"') return null;
  const literal = text.slice(q.from, q.to);
  const key = hasVariable(literal) ? null : unquote(literal);
  return key === null || key === '' ? null : made(key, i + 2);
}

/** A whole text as a field, such as a key of the address; null when it is none. */
export function readField(text: string): Field | null {
  const tokens = lexTraceQL(text);
  const at = fieldAt(text, tokens, 0);
  return at !== null && at.next === tokens.length ? at.field : null;
}

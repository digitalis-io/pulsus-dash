/**
 * The generic half of an integration's form (#763 §3.3, §3.4): a kind is a list of fields, each at
 * a JSON pointer into its settings, and these functions read, write and check it. `writeForm`
 * clones the settings as read and changes only the pointers whose value the user changed, so a
 * setting this version does not know is never dropped.
 */
import type { ContactsMessageId } from './t';
import {
  holdsSecret,
  NO_SECRET,
  savedStatus,
  secretOf,
  wireSecret,
  type SecretDraft,
  type SecretStatus,
} from './secret';

export type Json = Readonly<Record<string, unknown>>;

/** A webhook header: a plain value or a secret, which the server stores under the header's name. */
export interface HeaderRow {
  readonly id: string;
  /** The header as read; null when new. */
  readonly base: Json | null;
  readonly name: string;
  readonly secret: boolean;
  readonly value: string;
  readonly slot: SecretDraft;
}

export type FormValue = string | boolean | SecretDraft | readonly HeaderRow[];
/** The form's values, keyed by JSON pointer into the settings. */
export type Form = Readonly<Record<string, FormValue>>;

export interface FieldOption {
  readonly id: string;
  readonly label: ContactsMessageId | { readonly text: string };
}

export type FieldType =
  | 'text'
  | 'number'
  | 'select'
  /** Shows a group of fields; off, its pointer is written as `off`. */
  | 'switch'
  /** Comma-separated in the form, an array in the settings. */
  | 'addresses'
  | 'list'
  | 'secret'
  /** A plain multi-line PEM. */
  | 'pem'
  /** Two PEM secrets (`pointer` and `pair`), set and removed together. */
  | 'certificate'
  | 'headers';

export interface FieldDef {
  readonly pointer: string;
  readonly type: FieldType;
  readonly label: ContactsMessageId;
  readonly hint?: ContactsMessageId;
  /** What the field accepts, shown as the text of its `contact.<path>.invalid`. */
  readonly rule: ContactsMessageId;
  readonly required?: true;
  readonly default?: string;
  readonly options?: readonly FieldOption[];
  readonly advanced?: true;
  /** Whether the form has the field now; one it no longer has is removed from the settings. */
  readonly when?: (f: Form) => boolean;
  readonly off?: null;
  readonly min?: number;
  readonly max?: number;
  /** `any`: http or https (the server decides on http); `https`: https only. */
  readonly url?: 'any' | 'https';
  readonly pair?: string;
  readonly pairRule?: ContactsMessageId;
  /** The secret that must be typed again when this field changes (§4.3). */
  readonly binds?: string;
  readonly test?: RegExp;
  /** A typed value loses the spaces around it (a URL or a key; never a password). */
  readonly trim?: true;
}

/** A client check's failure: the server's pointer (within the settings) and message key. */
export interface FieldIssue {
  readonly pointer: string;
  readonly key: string;
}

function isObject(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The server's key of an invalid setting: `contact.<pointer without indices>.invalid`. */
export function invalidKey(pointer: string): string {
  return '';
}

export function getAt(root: Json, pointer: string): unknown {
  let node: unknown = root;
  for (const k of pointer.split('/').slice(1)) {
    if (!isObject(node)) return undefined;
    node = node[k];
  }
  return node;
}

type Mutable = Record<string, unknown>;

/** Sets (`undefined`: removes) a member of `root`, a private copy; an emptied parent goes too. */
export function setAt(root: Mutable, pointer: string, value: unknown): void {
  const path = pointer.split('/').slice(1);
  const last = path.pop() ?? '';
  const parents: [Mutable, string][] = [];
  let node = root;
  for (const k of path) {
    if (!isObject(node[k])) {
      if (value === undefined) return;
      node[k] = {};
    }
    parents.push([node, k]);
    node = node[k] as Mutable;
  }
  if (value !== undefined) {
    node[last] = value;
    return;
  }
  if (!Object.hasOwn(node, last)) return;
  Reflect.deleteProperty(node, last);
  for (const [parent, k] of parents.reverse()) {
    if (Object.keys(parent[k] as Mutable).length > 0) return;
    Reflect.deleteProperty(parent, k);
  }
}

/** Splits at commas and line ends outside quotes and angle brackets ("Lee, Sam" <sam@…>). */
export function splitList(text: string): string[] {
  return [];
}

export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  }
  if (!isObject(a) || !isObject(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && sameValue(a[k], b[k]))
  );
}

/** `n` random characters of `[0-9a-z]`, as the server makes uids. */
export function randomId(n: number): string {
  const abc = '0123456789abcdefghijklmnopqrstuvwxyz';
  let out = '';
  while (out.length < n) {
    for (const b of crypto.getRandomValues(new Uint8Array(n))) {
      if (b < 252 && out.length < n) out += abc.charAt(b % 36);
    }
  }
  return out;
}

function readHeaders(v: unknown): readonly HeaderRow[] {
  if (!Array.isArray(v)) return [];
  return v.filter(isObject).map((h, i) => ({
    id: `h${String(i)}`,
    base: h,
    name: typeof h['name'] === 'string' ? h['name'] : '',
    secret: h['value'] === undefined,
    value: typeof h['value'] === 'string' ? h['value'] : '',
    slot: secretOf(h['secretValue']),
  }));
}

function writeHeader(h: HeaderRow): Json {
  const out: Mutable = { ...h.base, name: h.name };
  if (h.secret) {
    Reflect.deleteProperty(out, 'value');
    setAt(out, '/secretValue', wireSecret(h.slot));
  } else {
    out['value'] = h.value;
    Reflect.deleteProperty(out, 'secretValue');
  }
  return out;
}

export function readForm(fields: readonly FieldDef[], settings: Json): Form {
  return {};
}

export function isActive(f: FieldDef, form: Form): boolean {
  return f.when?.(form) ?? true;
}

function encode(f: FieldDef, v: FormValue): unknown {
  const text = typeof v === 'string' ? v.trim() : '';
  if (f.type === 'addresses' || f.type === 'list') {
    const items = splitList(text);
    return items.length === 0 ? undefined : items;
  }
  if (text === '') return undefined;
  return f.type === 'number' ? Number(text) : text;
}

export function secretAt(form: Form, pointer: string): SecretDraft {
  const v = form[pointer];
  return isObject(v) && 'op' in v ? v : NO_SECRET;
}

/** The settings with the form's changes: a clone of `base`, owned pointers only (§3.3). */
export function writeForm(fields: readonly FieldDef[], form: Form, base: Json): Json {
  return {};
}

const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;

function validUrl(s: string, rule: 'any' | 'https'): boolean {
  if (/\s/.test(s) || !URL.canParse(s)) return false;
  const u = new URL(s);
  return (
    u.username === '' &&
    u.password === '' &&
    u.hostname !== '' &&
    (u.protocol === 'https:' || (rule === 'any' && u.protocol === 'http:'))
  );
}

function checkHeaders(pointer: string, rows: readonly HeaderRow[]): FieldIssue[] {
  const seen = new Set<string>();
  return rows.flatMap((h, i) => {
    const at = (m: string): FieldIssue => ({
      pointer: `${pointer}/${String(i)}/${m}`,
      key: invalidKey(`${pointer}/${m}`),
    });
    const lower = h.name.toLowerCase();
    const bad = !HEADER_NAME.test(h.name) || seen.has(lower);
    seen.add(lower);
    return [
      ...(bad ? [at('name')] : []),
      ...(h.secret && !holdsSecret(h.slot) ? [at('secretValue')] : []),
    ];
  });
}

/** What the server would refuse and the client can see: required values, ranges, URLs, names. */
export function checkForm(fields: readonly FieldDef[], form: Form): FieldIssue[] {
  return [];
}

/** The saved secret headers by lower-case name: the server stores a header's secret under it. */
export function savedHeaders(base: Json | null): ReadonlyMap<string, SecretStatus> {
  return new Map();
}

/** A renamed header: its saved secret stays with the old name, and comes back with it (§4.3). */
export function renameHeader(
  h: HeaderRow,
  name: string,
  saved: ReadonlyMap<string, SecretStatus>,
): HeaderRow {
  return h;
}

/**
 * A form's saved secrets matched to what is saved now (§3.3 `rebase`): one that is no longer saved
 * becomes an empty field that blocks the save; the server would drop it without a word.
 */
export function rebaseSecrets(fields: readonly FieldDef[], form: Form, current: Json | null): Form {
  return form;
}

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
  | 'headers'
  /** Named plain values: `{key, value}` objects. */
  | 'details';

export interface FieldDef {
  readonly pointer: string;
  readonly type: FieldType;
  readonly label: ContactsMessageId;
  /** Below the field; one that depends on the form is a function of it. */
  readonly hint?: ContactsMessageId | ((f: Form) => ContactsMessageId | undefined);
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
  /** Shown when a saved value is changed: what the change leaves behind. */
  readonly moved?: ContactsMessageId;
  /** The names a row of `details` may not have. */
  readonly reserved?: readonly string[];
  /** A row of `details`: what it is called, the rules of its name and value, and that it needs one. */
  readonly rows?: {
    readonly words: 'contacts.extra';
    readonly name: ContactsMessageId;
    readonly value: ContactsMessageId;
  };
  /** The secret that must be typed again when this field changes (§4.3). */
  readonly binds?: string;
  /** What a value looks like; of `details`, a row's name. */
  readonly test?: RegExp;
  /** A typed value loses the spaces around it (a URL or a key; never a password). */
  readonly trim?: true;
  /** Takes the form's whole width; long types and URLs do unless it is false. */
  readonly wide?: boolean;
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
  const parts = pointer.split('/').filter((p) => p !== '' && !/^\d+$/.test(p));
  return parts.length === 0 ? 'contact.settings.invalid' : `contact.${parts.join('.')}.invalid`;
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
  const parts = text.match(/(?:"(?:\\.|[^"\\])*"?|[^",;\n])+/g) ?? [];
  return parts.map((p) => p.trim()).filter((p) => p !== '');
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

/** The member that names a row of a `headers` or a `details` field. */
export const nameMember = (f: Pick<FieldDef, 'type'>): 'key' | 'name' =>
  f.type === 'details' ? 'key' : 'name';

function readRows(v: unknown, member: 'key' | 'name' = 'name'): readonly HeaderRow[] {
  if (!Array.isArray(v)) return [];
  return v.filter(isObject).map((h, i) => ({
    id: `h${String(i)}`,
    base: h,
    name: typeof h[member] === 'string' ? h[member] : '',
    secret: member === 'name' && h['value'] === undefined,
    value: typeof h['value'] === 'string' ? h['value'] : '',
    slot: secretOf(h['secretValue']),
  }));
}

function writeRow(h: HeaderRow, member: 'key' | 'name'): Json {
  const out: Mutable = { ...h.base, [member]: h.name };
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
  const out: Record<string, FormValue> = {};
  for (const f of fields) {
    const v = getAt(settings, f.pointer);
    switch (f.type) {
      case 'switch':
        out[f.pointer] = isObject(v);
        break;
      case 'secret':
        out[f.pointer] = secretOf(v);
        break;
      case 'certificate':
        out[f.pointer] = secretOf(v);
        out[f.pair ?? ''] = secretOf(getAt(settings, f.pair ?? ''));
        break;
      case 'headers':
      case 'details':
        out[f.pointer] = readRows(v, nameMember(f));
        break;
      default:
        out[f.pointer] = Array.isArray(v)
          ? v.join(', ')
          : typeof v === 'string' || typeof v === 'number'
            ? String(v)
            : (f.default ?? '');
    }
  }
  return out;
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
  const out = structuredClone(base) as Mutable;
  const was = readForm(fields, base);
  for (const f of fields) {
    const v = form[f.pointer] ?? '';
    if (!isActive(f, form)) {
      if (isActive(f, was)) {
        setAt(out, f.pointer, undefined);
        if (f.pair !== undefined) setAt(out, f.pair, undefined);
      }
      continue;
    }
    const same = sameValue(v, was[f.pointer]);
    switch (f.type) {
      case 'switch':
        if (!same) setAt(out, f.pointer, v === true ? {} : f.off);
        break;
      case 'secret':
      case 'certificate':
        for (const p of f.pair === undefined ? [f.pointer] : [f.pointer, f.pair]) {
          setAt(out, p, wireSecret(secretAt(form, p)));
        }
        break;
      case 'headers':
      case 'details': {
        const rows = v as readonly HeaderRow[];
        if (!same || rows.length > 0) {
          setAt(
            out,
            f.pointer,
            rows.length === 0 ? undefined : rows.map((h) => writeRow(h, nameMember(f))),
          );
        }
        break;
      }
      default:
        // A required value that the form filled in is written too: the server has no default for it.
        if (
          !same ||
          !isActive(f, was) ||
          (f.required === true && getAt(out, f.pointer) === undefined)
        ) {
          setAt(out, f.pointer, encode(f, v));
        }
    }
  }
  return out;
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
      // The server takes an empty value and clears the saved secret (#763 review r1).
      ...(!h.secret && h.value === '' && secretOf(h.base?.['secretValue']).op === 'keep'
        ? [{ ...at('value'), key: 'contact.headers.value.erases' }]
        : []),
    ];
  });
}

const bytes = (s: string): number => new TextEncoder().encode(s).length;

function checkDetails(f: FieldDef, rows: readonly HeaderRow[]): FieldIssue[] {
  const seen = new Set(f.reserved);
  return rows.flatMap((h, i) => {
    const at = (m: string): FieldIssue => ({
      pointer: `${f.pointer}/${String(i)}/${m}`,
      key: invalidKey(`${f.pointer}/${m}`),
    });
    const bad =
      h.name === '' || bytes(h.name) > 64 || seen.has(h.name) || f.test?.test(h.name) === false;
    const none = f.rows !== undefined && h.value === '';
    seen.add(h.name);
    return [...(bad ? [at('key')] : []), ...(none || bytes(h.value) > 1024 ? [at('value')] : [])];
  });
}

/** What the server would refuse and the client can see: required values, ranges, URLs, names. */
export function checkForm(fields: readonly FieldDef[], form: Form): FieldIssue[] {
  return fields.flatMap((f): FieldIssue[] => {
    if (!isActive(f, form)) return [];
    const v = form[f.pointer];
    const bad: FieldIssue[] = [{ pointer: f.pointer, key: invalidKey(f.pointer) }];
    switch (f.type) {
      case 'switch':
        return [];
      case 'headers':
        return checkHeaders(f.pointer, v as readonly HeaderRow[]);
      case 'details':
        return checkDetails(f, v as readonly HeaderRow[]);
      case 'certificate': {
        const [cert, key] = [secretAt(form, f.pointer), secretAt(form, f.pair ?? '')];
        // Written together or not at all; an empty Replacing pair is still to be typed.
        const lacks = (s: SecretDraft, other: SecretDraft): boolean =>
          (s.op === 'set' && s.value === '') || (s.op !== 'set' && other.op === 'set');
        return [
          ...(lacks(cert, key)
            ? [{ pointer: f.pointer, key: 'contact.secret.pair_required' }]
            : []),
          ...(lacks(key, cert)
            ? [{ pointer: f.pair ?? '', key: 'contact.secret.pair_required' }]
            : []),
        ];
      }
      case 'secret': {
        const s = secretAt(form, f.pointer);
        if (s.op === 'keep') return [];
        if (s.op !== 'set' || s.value === '')
          return f.required === true || s.op === 'set' ? bad : [];
        if (f.url !== undefined && !validUrl(s.value, f.url)) return bad;
        return f.test === undefined || f.test.test(s.value) ? [] : bad;
      }
      default: {
        const text = typeof v === 'string' ? v.trim() : '';
        if (text === '') return f.required === true ? bad : [];
        if (f.type === 'number') {
          const n = /^\d{1,9}$/.test(text) ? Number(text) : -1;
          return n >= (f.min ?? 0) && n <= (f.max ?? Infinity) ? [] : bad;
        }
        if (f.type === 'addresses') {
          return splitList(text).every((a) => /^[^\s@].*@[^\s@]+$/.test(a)) ? [] : bad;
        }
        if (f.url !== undefined && !validUrl(text, f.url)) return bad;
        return f.test === undefined || f.test.test(text) ? [] : bad;
      }
    }
  });
}

/** The saved secret headers by lower-case name: the server stores a header's secret under it. */
export function savedHeaders(base: Json | null): ReadonlyMap<string, SecretStatus> {
  const out = new Map<string, SecretStatus>();
  for (const h of readRows(base?.['headers'])) {
    const st = savedStatus(h.slot);
    if (h.secret && st !== null) out.set(h.name.toLowerCase(), st);
  }
  return out;
}

/** A renamed header: its saved secret stays with the old name, and comes back with it (§4.3). */
export function renameHeader(
  h: HeaderRow,
  name: string,
  saved: ReadonlyMap<string, SecretStatus>,
): HeaderRow {
  const status = saved.get(name.toLowerCase()) ?? null;
  const slot: SecretDraft =
    h.slot.op === 'set' && h.slot.value !== ''
      ? { op: 'set', value: h.slot.value, status }
      : status === null
        ? NO_SECRET
        : { op: 'keep', status };
  return { ...h, name, slot };
}

/**
 * A form's saved secrets matched to what is saved now (§3.3 `rebase`): one that is no longer saved
 * becomes an empty field that blocks the save; the server would drop it without a word.
 */
export function rebaseSecrets(fields: readonly FieldDef[], form: Form, current: Json | null): Form {
  const now = readForm(fields, current ?? {});
  const headers = savedHeaders(current);
  const move = (s: SecretDraft, status: SecretStatus | null): SecretDraft => {
    if (s.op === 'none' || (s.op === 'set' && s.status === null)) return s;
    if (s.op === 'set') return { ...s, status: status ?? { set: false } };
    if (status !== null) return { op: s.op, status };
    return s.op === 'keep' ? { op: 'set', value: '', status: { set: false } } : NO_SECRET;
  };
  const out: Record<string, FormValue> = { ...form };
  for (const f of fields) {
    if (f.type === 'secret' || f.type === 'certificate') {
      for (const p of f.pair === undefined ? [f.pointer] : [f.pointer, f.pair]) {
        out[p] = move(secretAt(form, p), savedStatus(secretAt(now, p)));
      }
    } else if (f.type === 'headers') {
      out[f.pointer] = (form[f.pointer] as readonly HeaderRow[]).map((h) => ({
        ...h,
        slot: move(h.slot, headers.get(h.name.toLowerCase()) ?? null),
      }));
    }
  }
  return out;
}

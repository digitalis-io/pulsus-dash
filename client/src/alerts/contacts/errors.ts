/**
 * Validation problems on the fields they are about (#763 §4.5). `/integrations/<i>/…` becomes the
 * integration's uid as the errors arrive, so removing or adding a card moves none of them; within
 * an integration the longest field pointer that matches wins, else the card.
 */
import type { FieldError } from '../../api/types';
import { invalidKey, type FieldDef } from './form';
import { fieldRules, incidentNames, kindLabel, kindOf, KINDS } from './kinds';
import type { Role } from './draft';
import { tc, type ContactsMessageId } from './t';

export interface ContactError {
  /** The integration's uid; null for the contact point itself. */
  readonly uid: string | null;
  /** The field's pointer (in the settings, or from the body root); null: the card or the page. */
  readonly field: string | null;
  /** The pointer below the field, such as `/0/name` of the headers. */
  readonly rest: string;
  readonly key: string;
  readonly text: string;
  /** Where it is, for the summary. */
  readonly where: string;
}

/** The contact point's own fields: their labels and rules. */
const POINT_FIELDS: Readonly<Record<string, readonly [ContactsMessageId, ContactsMessageId]>> = {
  '/name': ['contacts.editor.name', 'contacts.rule.name'],
  '/integrations': ['contacts.editor.integrations', 'contacts.rule.integrations'],
  '/delivery': ['contacts.delivery.title', 'contacts.rule.rateLimit'],
  '/delivery/retries': ['contacts.delivery.retries', 'contacts.rule.retries'],
  '/delivery/timeoutSeconds': ['contacts.delivery.timeout', 'contacts.rule.timeout'],
  '/delivery/sendResolved': ['contacts.delivery.sendResolved', 'contacts.rule.sendResolved'],
  '/delivery/rateLimit': ['contacts.delivery.rateLimit', 'contacts.rule.rateLimit'],
  '/delivery/rateLimit/count': ['contacts.delivery.count', 'contacts.rule.count'],
  '/delivery/rateLimit/intervalSeconds': ['contacts.delivery.interval', 'contacts.rule.interval'],
  '/isDefault': ['contacts.role.isDefault', 'contacts.roles.takenUnknown'],
  '/isFallback': ['contacts.role.isFallback', 'contacts.roles.takenUnknown'],
  '/isHeartbeat': ['contacts.role.isHeartbeat', 'contacts.roles.takenUnknown'],
};

/** The keys whose text is not a field's rule. */
const SPECIAL: Readonly<Record<string, ContactsMessageId>> = {
  'contact.url.https_required': 'contacts.error.httpsRequired',
  'contact.secret.rebind_required': 'contacts.error.rebind',
  'contact.headers.value.erases': 'contacts.error.headerErased',
  'contact.secret.pair_required': 'contacts.error.pair',
  'contact.tls.clientCert.expired': 'contacts.error.certExpired',
  'contact.tls.clientKey.mismatch': 'contacts.error.keyMismatch',
  'secret.empty': 'contacts.error.secretEmpty',
  'secret.too_long': 'contacts.error.secretLong',
  'secret.not_utf8': 'contacts.error.secretText',
  'secret.value.nul': 'contacts.error.secretText',
  'contact.webhook.rollout_pending': 'contacts.error.rollout',
  'contact.push.public_url_required': 'contacts.error.publicUrl',
  'contact.isHeartbeat.fallback': 'contacts.roles.both',
  'contact.integrations.unsupported': 'contacts.card.unsupported',
  'contact.integrations.kind.immutable': 'contacts.error.kindChanged',
  'contact.integrations.kind.invalid': 'contacts.error.kindUnknown',
  'contact.templates.invalid': 'contacts.rule.templates',
  'contact.templates.title.invalid': 'contacts.rule.templates',
  'contact.templates.text.invalid': 'contacts.rule.templates',
  'contact.templates.title.budget': 'contacts.error.budget',
  'contact.templates.text.budget': 'contacts.error.budget',
  'contact.tls.invalid': 'contacts.rule.tls',
};

/** What a kind that opens incidents refuses: `<prefix><kind>`; the text names those kinds. */
const INCIDENTS: readonly (readonly [string, ContactsMessageId])[] = [
  ['contact.isHeartbeat.', 'contacts.incidents.heartbeat'],
  ['contact.delivery.sendResolved.', 'contacts.incidents.resolved'],
];

function incidentText(key: string, integrations: readonly { kind: string }[]): string | null {
  for (const [prefix, id] of INCIDENTS) {
    if (!key.startsWith(prefix)) continue;
    const kind = key.slice(prefix.length);
    const name = incidentNames([{ kind }, ...integrations]);
    if (kindOf(kind)?.incidents === true) return tc(id, { name });
  }
  return null;
}

/** Whether `key` refuses the heartbeat role because of an integration, not of the point's other role. */
export const barsHeartbeat = (key: string): boolean =>
  key.startsWith('contact.isHeartbeat.') && incidentText(key, []) !== null;

/** The keys whose text needs its value (`contacts.error.other`). */
function textOf(key: string, rule: ContactsMessageId | undefined): string {
  const special = SPECIAL[key];
  if (special !== undefined) return tc(special);
  return key.endsWith('.invalid') && rule !== undefined
    ? tc(rule)
    : tc('contacts.error.other', { key });
}

/** Whether `key` has a text of its own, on any kind's form or on the contact point. */
export function hasErrorText(key: string): boolean {
  return (
    Object.hasOwn(SPECIAL, key) ||
    incidentText(key, []) !== null ||
    KINDS.some((k) => fieldRules(k).has(key)) ||
    Object.keys(POINT_FIELDS).some((p) => invalidKey(p) === key)
  );
}

const covers = (field: string, pointer: string): boolean =>
  pointer === field || pointer.startsWith(`${field}/`);

/** The field a settings pointer is about: the longest that covers it. */
function fieldAt(
  fields: readonly FieldDef[],
  pointer: string,
): { readonly field: string; readonly label: string } | null {
  let best: { field: string; label: string } | null = null;
  for (const f of fields) {
    const own = { field: f.pointer, label: tc(f.label) };
    const all =
      f.pair === undefined ? [own] : [own, { field: f.pair, label: tc('contacts.field.keyPem') }];
    for (const x of all) {
      if (covers(x.field, pointer) && x.field.length > (best?.field.length ?? -1)) best = x;
    }
  }
  return best;
}

function mapOne(e: FieldError, order: readonly { uid: string; kind: string }[]): ContactError {
  const { pointer, messageKey: key } = e;
  const m = /^\/integrations\/(\d+)(\/.*)?$/.exec(pointer);
  const at = m === null ? undefined : order[Number(m[1])];
  if (at !== undefined) {
    const rest = m?.[2] ?? '';
    const inSettings = rest.startsWith('/settings') ? rest.slice('/settings'.length) : null;
    const k = kindOf(at.kind);
    const hit = inSettings === null || k === undefined ? null : fieldAt(k.fields, inSettings);
    const text = textOf(key, k === undefined ? undefined : fieldRules(k).get(key));
    const card = kindLabel(at.kind);
    return {
      uid: at.uid,
      field: hit?.field ?? null,
      rest: hit === null ? rest : (inSettings ?? '').slice(hit.field.length),
      key,
      text,
      where: hit === null ? card : `${card}, ${hit.label}`,
    };
  }
  const field =
    Object.keys(POINT_FIELDS)
      .filter((f) => covers(f, pointer))
      .sort((a, b) => b.length - a.length)[0] ?? null;
  const def = field === null ? undefined : POINT_FIELDS[field];
  return {
    uid: null,
    field,
    rest: field === null ? pointer : pointer.slice(field.length),
    key,
    text: incidentText(key, order) ?? textOf(key, def?.[1]),
    where: def === undefined ? '' : tc(def[0]),
  };
}

/** The server's or the client's field errors, on the integrations in the order they were sent. */
export function mapErrors(
  fields: readonly FieldError[],
  order: readonly { readonly uid: string; readonly kind: string }[],
): ContactError[] {
  return fields.map((e) => mapOne(e, order));
}

const TAKEN: Readonly<Record<string, Role>> = {
  default_taken: 'isDefault',
  fallback_taken: 'isFallback',
  heartbeat_taken: 'isHeartbeat',
};

/** A 409 of a role another contact point holds, on that role; null for any other reason. */
export function roleError(
  reason: unknown,
  holder: (r: Role) => string | null,
): ContactError | null {
  const role = typeof reason === 'string' ? TAKEN[reason] : undefined;
  if (role === undefined) return null;
  const name = holder(role);
  return {
    uid: null,
    field: `/${role}`,
    rest: '',
    key: String(reason),
    text: name === null ? tc('contacts.roles.takenUnknown') : tc('contacts.roles.taken', { name }),
    where: tc(`contacts.role.${role}`),
  };
}

/** The errors left after an edit of a field. */
export function withoutField(
  errors: readonly ContactError[],
  uid: string | null,
  field: string,
): readonly ContactError[] {
  const left = errors.filter(
    (e) => e.uid !== uid || e.field === null || !(covers(field, e.field) || covers(e.field, field)),
  );
  return left.length === errors.length ? errors : left;
}

/**
 * The contact point being edited (#763 §3.3). `base` is the contact point as read: `toBody` clones
 * it and overwrites only what the form owns, so message templates, a kind without a form and any
 * member this version does not know go back as they came. A secret goes out as keep, a value or
 * null, never as anything read.
 */
import type { components } from '../../api/gen/schema';
import { getAt, randomId, rebaseSecrets, sameValue, setAt, type Form, type Json } from './form';
import { kindLabel, kindOf, type KindDef } from './kinds';
import { tc } from './t';

type S = components['schemas'];
export type ContactPoint = S['ContactPoint'];
export type ContactPointBody = S['ContactPointWrite'];
type Integration = ContactPoint['integrations'][number];

export const ROLES = ['isDefault', 'isFallback', 'isHeartbeat'] as const;
export type Role = (typeof ROLES)[number];

export interface DeliveryForm {
  readonly retries: string;
  readonly timeoutSeconds: string;
  readonly sendResolved: boolean;
  readonly rateLimit: boolean;
  readonly count: string;
  readonly intervalSeconds: string;
}

export interface IntegrationDraft {
  readonly uid: string;
  /** Stored under this uid, so the server can test it and keep its secrets. */
  readonly saved: boolean;
  readonly kind: string;
  readonly disabled: boolean;
  /** The integration as read; null when new. */
  readonly base: Integration | null;
  /** Null for a kind without a form. */
  readonly form: Form | null;
}

export interface ContactDraft {
  /** The contact point as read; null on create. */
  readonly base: ContactPoint | null;
  readonly uid: string;
  readonly name: string;
  readonly delivery: DeliveryForm;
  readonly roles: Readonly<Record<Role, boolean>>;
  readonly integrations: readonly IntegrationDraft[];
}

export const MAX_INTEGRATIONS = 20;

/** The members of a read that a write does not send. */
const READ_ONLY = [
  'version',
  'etag',
  'createdAt',
  'updatedAt',
  'health',
  'limitsState',
  'managedBy',
] as const;

function deliveryOf(d: ContactPoint['delivery'] | undefined): DeliveryForm {
  const limit = d?.rateLimit;
  return {
    retries: String(d?.retries ?? 5),
    timeoutSeconds: String(d?.timeoutSeconds ?? 10),
    sendResolved: d?.sendResolved ?? true,
    rateLimit: limit !== undefined,
    count: String(limit?.count ?? 10),
    intervalSeconds: String(limit?.intervalSeconds ?? 60),
  };
}

export function isUnsupported(i: IntegrationDraft): boolean {
  return i.base !== null && 'unsupported' in i.base;
}

export function settingsOf(i: IntegrationDraft): Json {
  return i.base !== null && 'settings' in i.base ? i.base.settings : {};
}

function integrationOf(i: Integration): IntegrationDraft {
  const draft = { uid: i.uid, saved: true, kind: i.kind, disabled: i.disabled, base: i };
  const k = 'unsupported' in i ? undefined : kindOf(i.kind);
  return { ...draft, form: k?.read(settingsOf({ ...draft, form: null })) ?? null };
}

export function draftOf(cp: ContactPoint): ContactDraft {
  return {
    base: cp,
    uid: cp.uid,
    name: cp.name,
    delivery: deliveryOf(cp.delivery),
    roles: { isDefault: cp.isDefault, isFallback: cp.isFallback, isHeartbeat: cp.isHeartbeat },
    integrations: cp.integrations.map(integrationOf),
  };
}

/** A new contact point; the client names it, so a create whose answer is lost can be found. */
export function newDraft(): ContactDraft {
  return {
    base: null,
    uid: randomId(12),
    name: '',
    delivery: deliveryOf(undefined),
    roles: { isDefault: false, isFallback: false, isHeartbeat: false },
    integrations: [],
  };
}

export function newIntegration(k: KindDef): IntegrationDraft {
  return {
    uid: randomId(8),
    saved: false,
    kind: k.kind,
    disabled: false,
    base: null,
    form: k.create(),
  };
}

function writeIntegration(i: IntegrationDraft): Json {
  if (isUnsupported(i)) throw new Error('an unsupported integration cannot be written');
  const k = kindOf(i.kind);
  const settings =
    i.form === null || k === undefined ? settingsOf(i) : k.write(i.form, settingsOf(i));
  return { ...i.base, uid: i.uid, kind: i.kind, disabled: i.disabled, settings };
}

/** Whether an integration opens incidents (PagerDuty): resolved notifications then always go out. */
export function opensIncidents(d: ContactDraft): boolean {
  return d.integrations.some((i) => kindOf(i.kind)?.incidents === true);
}

/** Whether a saved contact point holds one of them: without it, its open incidents stay open. */
export const leavesIncidents = (saved: readonly Integration[]): boolean =>
  saved.some((i) => kindOf(i.kind)?.incidents === true);

/** Send resolved as it is shown and saved; the user's own choice stays in the draft. */
export function sendsResolved(d: ContactDraft): boolean {
  return d.delivery.sendResolved || opensIncidents(d);
}

function writeDelivery(d: ContactDraft): Json {
  const f = d.delivery;
  const was = deliveryOf(d.base?.delivery);
  const out: Record<string, unknown> = { ...d.base?.delivery };
  const put = (member: string, same: boolean, value: unknown): void => {
    if (!same || d.base === null) setAt(out, `/${member}`, value);
  };
  put('retries', f.retries === was.retries, Number(f.retries));
  put('timeoutSeconds', f.timeoutSeconds === was.timeoutSeconds, Number(f.timeoutSeconds));
  const resolved = sendsResolved(d);
  put('sendResolved', resolved === was.sendResolved, resolved);
  put(
    'rateLimit',
    f.rateLimit === was.rateLimit &&
      (!f.rateLimit || (f.count === was.count && f.intervalSeconds === was.intervalSeconds)),
    f.rateLimit
      ? { count: Number(f.count), intervalSeconds: Number(f.intervalSeconds) }
      : undefined,
  );
  return out;
}

/** The body of a save. Never cached or logged: it holds the typed secrets. */
export function toBody(d: ContactDraft): ContactPointBody {
  const out: Record<string, unknown> = {
    ...d.base,
    uid: d.uid,
    name: d.name.trim(),
    ...d.roles,
    delivery: writeDelivery(d),
    integrations: d.integrations.map(writeIntegration),
  };
  for (const k of READ_ONLY) Reflect.deleteProperty(out, k);
  return out as unknown as ContactPointBody;
}

/** What the client can check: pointers from the body root, as the server's are. */
export function checkDraft(d: ContactDraft): { pointer: string; messageKey: string }[] {
  const out: { pointer: string; messageKey: string }[] = [];
  const add = (pointer: string, messageKey: string): void => {
    out.push({ pointer, messageKey });
  };
  const n = Array.from(d.name.trim()).length;
  if (n < 1 || n > 100) add('/name', 'contact.name.invalid');
  if (d.integrations.length > MAX_INTEGRATIONS) {
    add('/integrations', 'contact.integrations.invalid');
  }
  if (d.roles.isHeartbeat && opensIncidents(d))
    add('/isHeartbeat', 'contact.isHeartbeat.pagerduty');
  const range = (member: string, text: string, min: number, max: number): void => {
    if (/^\d{1,6}$/.test(text.trim()) && Number(text) >= min && Number(text) <= max) return;
    add(`/delivery/${member}`, `contact.delivery.${member.replace('/', '.')}.invalid`);
  };
  range('retries', d.delivery.retries, 0, 10);
  range('timeoutSeconds', d.delivery.timeoutSeconds, 1, 30);
  if (d.delivery.rateLimit) {
    range('rateLimit/count', d.delivery.count, 1, 1000);
    range('rateLimit/intervalSeconds', d.delivery.intervalSeconds, 1, 3600);
  }
  d.integrations.forEach((i, at) => {
    const base = `/integrations/${String(at)}`;
    if (isUnsupported(i)) add(base, 'contact.integrations.unsupported');
    if (i.form === null) return;
    for (const e of kindOf(i.kind)?.check(i.form) ?? []) add(`${base}/settings${e.pointer}`, e.key);
  });
  return out;
}

/**
 * Save mine (§4.4): `d` over the contact point as it is now. What the form owns comes from the
 * draft; everything else (templates, unknown members, settings without a field) from `current`, and
 * so does a role the user did not change: it may have been moved away meanwhile.
 */
export function rebase(d: ContactDraft, current: ContactPoint): ContactDraft {
  const { base } = d;
  const role = (r: Role): boolean =>
    base === null || d.roles[r] !== base[r] ? d.roles[r] : current[r];
  return {
    ...d,
    base: current,
    roles: {
      isDefault: role('isDefault'),
      isFallback: role('isFallback'),
      isHeartbeat: role('isHeartbeat'),
    },
    integrations: d.integrations.map((i) => {
      const theirs = current.integrations.find((c) => c.uid === i.uid && c.kind === i.kind);
      const next: IntegrationDraft = {
        ...i,
        saved: theirs !== undefined,
        base: theirs ?? (i.form === null ? i.base : null),
      };
      const k = kindOf(i.kind);
      if (i.form === null || k === undefined) return next;
      const now = theirs === undefined ? null : settingsOf(next);
      return { ...next, form: rebaseSecrets(k.fields, i.form, now) };
    }),
  };
}

/**
 * Whether `now` is `was` with the role moved here and nothing else: a higher version alone may be
 * someone else's save.
 */
export function onlyMoved(was: ContactPoint, now: ContactPoint, role: Role): boolean {
  const own = (p: ContactPoint): unknown => {
    const out: Record<string, unknown> = { ...p, [role]: true };
    for (const k of READ_ONLY) Reflect.deleteProperty(out, k);
    return out;
  };
  return sameValue(own(was), own(now));
}

export function sameDraft(a: ContactDraft, b: ContactDraft): boolean {
  return sameValue({ ...a, base: null }, { ...b, base: null });
}

function nameOf(i: Integration): string {
  const d = integrationOf(i);
  const summary = d.form === null ? '' : (kindOf(i.kind)?.summary(d.form) ?? '');
  return summary === '' ? kindLabel(i.kind) : `${kindLabel(i.kind)} (${summary})`;
}

/** The integrations of `current` that saving `d` would remove. */
export function removedBy(d: ContactDraft, current: ContactPoint): string[] {
  return current.integrations
    .filter((c) => !d.integrations.some((i) => i.uid === c.uid))
    .map(nameOf);
}

/** The settings without what a save of the same settings changes: statuses and server members. */
function secretTimes(settings: Json): { readonly plain: unknown; readonly times: string } {
  const times: string[] = [];
  const walk = (v: unknown, path: string): unknown => {
    if (Array.isArray(v)) return v.map((x, i) => walk(x, `${path}/${String(i)}`));
    if (typeof v !== 'object' || v === null) return v;
    if ('set' in v && typeof v.set === 'boolean') {
      times.push(`${path} ${String(getAt(v, '/rotated_at'))}`);
      return v.set;
    }
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, `${path}/${k}`)]));
  };
  return { plain: walk(settings, ''), times: times.join('\n') };
}

/** What someone else changed since `was` was read, one line each (the conflict dialog). */
export function changesOf(was: ContactPoint, now: ContactPoint): string[] {
  const out: string[] = [];
  if (was.name !== now.name) out.push(tc('contacts.conflict.name', { name: now.name }));
  for (const r of ROLES) {
    if (was[r] === now[r]) continue;
    const on = tc(now[r] ? 'contacts.conflict.on' : 'contacts.conflict.off');
    out.push(tc('contacts.conflict.role', { role: tc(`contacts.role.${r}`), on }));
  }
  if (!sameValue(was.delivery, now.delivery)) out.push(tc('contacts.conflict.delivery'));
  if (!sameValue(was.templates, now.templates)) out.push(tc('contacts.conflict.templates'));
  for (const i of now.integrations) {
    const old = was.integrations.find((x) => x.uid === i.uid);
    const name = nameOf(i);
    if (old === undefined) {
      out.push(tc('contacts.conflict.added', { name }));
      continue;
    }
    const a = secretTimes(old);
    const b = secretTimes(i);
    if (!sameValue(a.plain, b.plain)) out.push(tc('contacts.conflict.changed', { name }));
    if (a.times !== b.times) out.push(tc('contacts.conflict.secret', { name }));
  }
  for (const i of was.integrations) {
    if (!now.integrations.some((x) => x.uid === i.uid)) {
      out.push(tc('contacts.conflict.removed', { name: nameOf(i) }));
    }
  }
  return out;
}

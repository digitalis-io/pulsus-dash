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
  return i.base !== null && 'settings' in i.base ? (i.base.settings as Json) : {};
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

function writeDelivery(d: ContactDraft): Json {
  const f = d.delivery;
  const was = deliveryOf(d.base?.delivery);
  const out: Record<string, unknown> = { ...d.base?.delivery };
  const put = (member: string, same: boolean, value: unknown): void => {
    if (!same || d.base === null) setAt(out, `/${member}`, value);
  };
  put('retries', f.retries === was.retries, Number(f.retries));
  put('timeoutSeconds', f.timeoutSeconds === was.timeoutSeconds, Number(f.timeoutSeconds));
  put('sendResolved', f.sendResolved === was.sendResolved, f.sendResolved);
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
  return { name: d.name, integrations: [] } as unknown as ContactPointBody;
}

/** What the client can check: pointers from the body root, as the server's are. */
export function checkDraft(d: ContactDraft): { pointer: string; messageKey: string }[] {
  return [];
}

/**
 * Save mine (§4.4): `d` over the contact point as it is now. What the form owns comes from the
 * draft; everything else (templates, unknown members, settings without a field) from `current`.
 */
export function rebase(d: ContactDraft, current: ContactPoint): ContactDraft {
  return d;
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
  return [];
}

/** The settings without what a save of the same settings changes: statuses and server members. */
function secretTimes(settings: Json): { readonly plain: unknown; readonly times: string } {
  const times: string[] = [];
  const walk = (v: unknown, path: string): unknown => {
    if (Array.isArray(v)) return v.map((x, i) => walk(x, `${path}/${String(i)}`));
    if (typeof v !== 'object' || v === null) return v;
    if ('set' in v && typeof v.set === 'boolean') {
      times.push(`${path} ${String(getAt(v as Json, '/rotated_at'))}`);
      return v.set;
    }
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, `${path}/${k}`)]));
  };
  return { plain: walk(settings, ''), times: times.join('\n') };
}

/** What someone else changed since `was` was read, one line each (the conflict dialog). */
export function changesOf(was: ContactPoint, now: ContactPoint): string[] {
  return [];
}

/**
 * An entry of the audit log in words (ENT-018): what was done, the few things that say most of it, and the exact change, part by
 * part. A diff mostly has the new values only, so a sentence says "is now", and "from … to …" only where it has both.
 */
import type { AuditEntry } from '../../../api/audit';
import { ApiError } from '../../../api/types';
import { formatMoment } from '../../../i18n/format';
import { auditActions, auditMessages, auditThings } from '../../../i18n/messages.audit';
import { fill, t, type MessageId } from '../../../i18n/t';
import type { When } from '../../shared/history/changeText';

export type AuditTextId = keyof typeof auditMessages;
export const tau = (id: AuditTextId, values?: Readonly<Record<string, string | number>>): string =>
  fill(auditMessages[id], values);

/** The `hint.reason` of a refusal, or ''. */
export function reasonOf(e: unknown): string {
  const detail = e instanceof ApiError ? e.detail : undefined;
  const reason = (detail as { hint?: { reason?: unknown } } | undefined)?.hint?.reason;
  return typeof reason === 'string' ? reason : '';
}

const own = <V>(of: Readonly<Record<string, V>>, key: string): V | undefined =>
  Object.hasOwn(of, key) ? of[key] : undefined;

/** "the board Checkout", or "a board" when nobody can say which. */
export function thing({ kind, name }: { readonly kind: string; readonly name?: string }): string {
  const [named, some] = own(auditThings, kind) ?? [kind, kind];
  return name === undefined || name === '' ? some : fill(named, { name });
}

/** What was done, without who. An action that only a newer server knows is named as it is. */
export const sentence = (e: AuditEntry): string =>
  fill(own(auditActions, e.action) ?? `${e.action}: {it}`, { it: thing(e.resource) });

const roleName = (r: unknown): string => {
  const id = `role.${String(r)}`;
  return ['viewer', 'responder', 'editor', 'admin'].includes(String(r))
    ? t(id as MessageId)
    : String(r);
};

/** What stands beside the sentence, from the few parts of the diff that a list has. */
export function beside(e: AuditEntry, { now, timeZone }: When): string {
  const v: Readonly<Record<string, unknown>> = e.values ?? {};
  const pair = (k: string): readonly [unknown, unknown] | null =>
    Array.isArray(v[k]) ? (v[k] as [unknown, unknown]) : null;
  const out: string[] = [];
  if (e.resource.kind === 'silence' && typeof v['until'] === 'number' && e.action !== 'silence.end')
    out.push(tau('until', { time: formatMoment(v['until'], now, timeZone) }));
  const role = pair('role');
  if (role !== null) out.push(tau('role', { from: roleName(role[0]), to: roleName(role[1]) }));
  if (e.action === 'user.update' && typeof v['active'] === 'boolean')
    out.push(tau(v['active'] ? 'enabled' : 'disabled'));
  if (v['name'] === true) out.push(tau('renamed'));
  if (v['everywhere'] === true) out.push(tau('everywhere'));
  if (e.action === 'retention_policy.update')
    out.push(
      tau(e.resource.id === 'eval_health' ? 'days' : 'months', {
        from: String(v['from']),
        to: String(v['to']),
      }),
    );
  if (v['format'] === 'csv' || v['format'] === 'jsonl') out.push(tau(v['format']));
  return out.join(', ');
}

/** Names of parts that say nothing by themselves. */
const WORDS: Readonly<Record<string, string>> = {
  for: 'waiting time',
  ref: 'name',
  op: 'comparison',
  lang: 'language',
  dek_id: 'key',
  kek_ref: 'main key',
  expires_at: 'valid until',
  temporary: 'temporary password',
};
/** `groupWait` and `group_wait` are "group wait"; the place of one of several counts from 1. */
const word = (k: string): string =>
  own(WORDS, k) ??
  (/^\d+$/.test(k)
    ? String(Number(k) + 1)
    : k
        .replace(/_/g, ' ')
        .replace(/([a-z])([A-Z])/g, (_, a: string, b: string) => `${a} ${b.toLowerCase()}`));
const nameOf = (path: readonly string[]): string => {
  const name = path.map(word).join(' › ');
  return name.charAt(0).toUpperCase() + name.slice(1);
};

const LONG = 200;
/** So many parts are told; the exact ones are in the export. */
const MOST = 20;
/** A moment, in the two ways that a diff has one. */
const ISO = /^\d{4}-\d\d-\d\dT[\d:.]+Z$/;
const MS_FROM = Date.UTC(2020, 0);
const MS_TO = Date.UTC(2100, 0);

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function valueOf(v: unknown, { now, timeZone }: When): string {
  if (typeof v === 'boolean') return tau(v ? 'yes' : 'no');
  if (typeof v === 'number' && v > MS_FROM && v < MS_TO) return formatMoment(v, now, timeZone);
  if (typeof v === 'string' && ISO.test(v)) return formatMoment(Date.parse(v), now, timeZone);
  const text = typeof v === 'string' ? v : JSON.stringify(v);
  return text.length > LONG ? `${text.slice(0, LONG)}…` : text;
}

/** Each part of a value with its place: what is in an object or a list of them stands by itself. Nothing is said of what is empty. */
function parts(v: unknown, path: readonly string[], when: When): (readonly [string, string])[] {
  if (v === null || v === undefined || v === '') return [];
  const isWords = Array.isArray(v) && v.every((x) => typeof x !== 'object');
  if (isWords && v.length > 0) return [[nameOf(path), v.map((x) => valueOf(x, when)).join(', ')]];
  if (typeof v === 'object')
    return Object.entries(v).flatMap(([k, x]) => parts(x, [...path, k], when));
  return [[nameOf(path), valueOf(v, when)]];
}

interface Op {
  readonly op: string;
  readonly path: string;
  readonly value?: unknown;
}

/** A JSON Patch. A `test` before a change says what was there. */
function ofPatch(ops: readonly Op[], when: When): string[] {
  const was = new Map(ops.filter((o) => o.op === 'test').map((o) => [o.path, o.value]));
  return ops.flatMap((o) => {
    if (o.op === 'test') return [];
    const path = o.path
      .split('/')
      .slice(1)
      .map((k) => k.replace(/~1/g, '/').replace(/~0/g, '~'));
    if (o.op === 'remove') return path.length === 0 ? [] : [tau('removed', { what: nameOf(path) })];
    const old = was.get(o.path);
    if (path.length > 0 && old !== undefined && !isObject(old) && !isObject(o.value))
      return [
        tau('fromTo', { what: nameOf(path), from: valueOf(old, when), to: valueOf(o.value, when) }),
      ];
    const isWhole = path.length === 0;
    return parts(o.value, path, when).map(([what, to]) =>
      tau(isWhole ? 'is' : o.op === 'add' ? 'added' : 'now', { what, to }),
    );
  });
}

const ofObject = (d: Readonly<Record<string, unknown>>, when: When): string[] =>
  Object.entries(d).flatMap(([k, v]) => {
    // Two values of one part are the old and the new one.
    if (Array.isArray(v) && v.length === 2 && v.every((x) => typeof x !== 'object'))
      return [
        tau('fromTo', { what: nameOf([k]), from: valueOf(v[0], when), to: valueOf(v[1], when) }),
      ];
    return parts(v, [k], when).map(([what, to]) => tau('is', { what, to }));
  });

/** The exact change, a sentence for each part. */
export function exactly(diff: unknown, when: When): readonly string[] {
  const all = Array.isArray(diff)
    ? ofPatch(diff as readonly Op[], when)
    : isObject(diff)
      ? ofObject(diff, when)
      : [];
  return all.length > MOST ? [...all.slice(0, MOST), tau('more', { n: all.length - MOST })] : all;
}

const PAGES: Readonly<Record<string, (id: string) => string>> = {
  board: (id) => `board/${id}`,
  alert_rule: (id) => `alerts/rules/${id}`,
  silence: (id) => `alerts/silences/${id}`,
  contact_point: (id) => `alerts/contact-points/${id}`,
  notification_policy: () => 'alerts/routing',
  user: () => 'admin/users',
  service_account: () => 'admin/users',
};
/** Where the thing is, below the tenant; null: it is gone, or has no page. */
export function pageOf({ kind, id, exists }: AuditEntry['resource']): string | null {
  return exists === true ? (own(PAGES, kind)?.(encodeURIComponent(id)) ?? null) : null;
}

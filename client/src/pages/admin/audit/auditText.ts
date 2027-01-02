/** An entry of the audit log in words (ENT-018): what was done, and the few things that say most of it. What changed exactly is in `exactly.ts`. */
import type { AuditEntry } from '../../../api/audit';
import { ApiError } from '../../../api/types';
import { formatMoment } from '../../../i18n/format';
import { auditActions } from '../../../i18n/messages.audit';
import { fill } from '../../../i18n/start';
import type { When } from '../../shared/history/changeText';
import { refusedFrom, refusedOf, refusedSentence } from './refused';
import { keptFor, own, roleName, tau, thing } from './words';

/** The `hint.reason` of a refusal, or ''. */
export function reasonOf(e: unknown): string {
  const detail = e instanceof ApiError ? e.detail : undefined;
  const reason = (detail as { hint?: { reason?: unknown } } | undefined)?.hint?.reason;
  return typeof reason === 'string' ? reason : '';
}

/** What was done, without who. An action that only a newer server knows is named as it is. */
export function sentence(e: AuditEntry): string {
  const refused = refusedOf(e);
  if (refused !== null) return refusedSentence(e, refused);
  return fill(own(auditActions, e.action) ?? `${e.action}: {it}`, { it: thing(e.resource) });
}

/** What stands beside the sentence, from the few parts of the diff that a list has. */
export function beside(e: AuditEntry, { now, timeZone }: When): string {
  const refused = refusedOf(e);
  if (refused !== null) return refusedFrom(refused);
  const v: Readonly<Record<string, unknown>> = e.values ?? {};
  const pair = (k: string): readonly [unknown, unknown] | null =>
    Array.isArray(v[k]) ? (v[k] as [unknown, unknown]) : null;
  const out: string[] = [];
  if (e.resource.kind === 'silence' && typeof v['until'] === 'number' && e.action !== 'silence.end')
    out.push(tau('until', { time: formatMoment(v['until'], now, timeZone) }));
  const role = pair('role');
  if (role !== null) out.push(tau('role', { from: roleName(role[0]), to: roleName(role[1]) }));
  if (typeof v['active'] === 'boolean') out.push(tau(v['active'] ? 'enabled' : 'disabled'));
  if (v['name'] === true) out.push(tau('renamed'));
  if (v['everywhere'] === true) out.push(tau('everywhere'));
  if (e.action === 'retention_policy.update') out.push(keptFor(e.resource.id, v['from'], v['to']));
  if (v['format'] === 'csv' || v['format'] === 'jsonl') out.push(tau(v['format']));
  return out.join(', ');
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

/** What the sentences of the audit log are made of (ENT-018). */
import { auditKept, auditMessages, auditThings } from '../../../i18n/messages.audit';
import { fill, t, type MessageId } from '../../../i18n/start';

export type AuditTextId = keyof typeof auditMessages;
export const tau = (id: AuditTextId, values?: Readonly<Record<string, string | number>>): string =>
  fill(auditMessages[id], values);

export const own = <V>(of: Readonly<Record<string, V>>, key: string): V | undefined =>
  Object.hasOwn(of, key) ? of[key] : undefined;

/** "the board Checkout", or "a board" when nobody can say which. Kept data are told apart by their id. */
export function thing({
  kind,
  id,
  name,
}: {
  readonly kind: string;
  readonly id?: string;
  readonly name?: string;
}): string {
  if (kind === 'retention_policy' && id !== undefined)
    return own(auditKept, id) ?? tau('kept', { id });
  const [named, some] = own(auditThings, kind) ?? [kind, kind];
  return name === undefined || name === '' ? some : fill(named, { name });
}

export const roleName = (r: unknown): string => {
  const id = `role.${String(r)}`;
  return ['viewer', 'responder', 'editor', 'admin'].includes(String(r))
    ? t(id as MessageId)
    : String(r);
};

/** "from 13 to 25 months": in what it is counted goes by the kind of data. */
export const keptFor = (id: string, from: unknown, to: unknown): string =>
  tau(
    id === 'eval_health' ? 'days' : ['alert_history', 'audit'].includes(id) ? 'months' : 'numbers',
    {
      from: String(from),
      to: String(to),
    },
  );

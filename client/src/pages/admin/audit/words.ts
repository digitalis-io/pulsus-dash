/** What the sentences of the audit log are made of (ENT-018). */
import { auditMessages, auditThings } from '../../../i18n/messages.audit';
import { fill } from '../../../i18n/t';

export type AuditTextId = keyof typeof auditMessages;
export const tau = (id: AuditTextId, values?: Readonly<Record<string, string | number>>): string =>
  fill(auditMessages[id], values);

export const own = <V>(of: Readonly<Record<string, V>>, key: string): V | undefined =>
  Object.hasOwn(of, key) ? of[key] : undefined;

/** "the board Checkout", or "a board" when nobody can say which. */
export function thing({ kind, name }: { readonly kind: string; readonly name?: string }): string {
  const [named, some] = own(auditThings, kind) ?? [kind, kind];
  return name === undefined || name === '' ? some : fill(named, { name });
}

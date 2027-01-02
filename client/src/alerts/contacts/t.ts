/**
 * The contact points screens' strings (#763): `t` over `i18n/messages.contacts.ts`, which loads
 * only with these routes. A missing id is a type error.
 */
import { contactsMessages } from '../../i18n/messages.contacts';
import { fill } from '../../i18n/start';

export type ContactsMessageId = keyof typeof contactsMessages;

/** The catalogue string for `id`, with each `{name}` replaced by `values[name]`. */
export function tc(
  id: ContactsMessageId,
  values?: Readonly<Record<string, string | number>>,
): string {
  return fill(contactsMessages[id], values);
}

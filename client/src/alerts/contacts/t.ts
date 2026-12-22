/**
 * The contact points screens' strings (#763): `t` over `i18n/messages.contacts.ts`, which loads
 * only with these routes. A missing id is a type error.
 */
import { contactsMessages } from '../../i18n/messages.contacts';

export type ContactsMessageId = keyof typeof contactsMessages;

/** The catalogue string for `id`, with each `{name}` replaced by `values[name]`. */
export function tc(
  id: ContactsMessageId,
  values?: Readonly<Record<string, string | number>>,
): string {
  const text: string = contactsMessages[id];
  if (values === undefined) return text;
  return text.replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name: string) => {
    const v = values[name];
    return v === undefined ? whole : String(v);
  });
}

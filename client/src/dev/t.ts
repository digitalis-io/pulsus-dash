import { fill, t as main, type MessageId } from '../i18n/t';
import { devMessages } from './messages';

const isDev = (id: string): id is keyof typeof devMessages => Object.hasOwn(devMessages, id);

/** `t` of `i18n/t.ts` over the galleries' own strings and the catalogue's. */
export function t(
  id: MessageId | keyof typeof devMessages,
  values?: Readonly<Record<string, string | number>>,
): string {
  return isDev(id) ? fill(devMessages[id], values) : main(id, values);
}

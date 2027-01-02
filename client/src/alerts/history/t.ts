/** The alert history's strings (#792): `t` over `i18n/messages.history.ts`, loaded with it. */
import { historyMessages } from '../../i18n/messages.history';
import { fill } from '../../i18n/start';

export type HistoryMessageId = keyof typeof historyMessages;

/** The catalogue string for `id`, with each `{name}` replaced by `values[name]`. */
export function th(
  id: HistoryMessageId,
  values?: Readonly<Record<string, string | number>>,
): string {
  return fill(historyMessages[id], values);
}

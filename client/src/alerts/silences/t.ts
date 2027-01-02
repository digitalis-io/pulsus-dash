/** The strings of silences: `t` over `i18n/messages.silences.ts`, loaded with what shows them. */
import { silenceMessages } from '../../i18n/messages.silences';
import { fill } from '../../i18n/start';

export type SilenceMessageId = keyof typeof silenceMessages;
type Values = Readonly<Record<string, string | number>>;

export const ts = (id: SilenceMessageId, values?: Values): string =>
  fill(silenceMessages[id], values);

/** The ids that also have a form for one. */
type Counted = {
  [K in SilenceMessageId]: `${K}.one` extends SilenceMessageId ? K : never;
}[SilenceMessageId];

/** With `{n}`, in the form for one when it is one. */
export const tn = (id: Counted, n: number, values?: Values): string =>
  ts(n === 1 ? (`${id}.one` as SilenceMessageId) : id, { n, ...values });

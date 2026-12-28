/** The panels' newer strings (#888): `t` over `i18n/messages.panels.ts`, loaded with a board or Explore. */
import { panelMessages } from '../i18n/messages.panels';
import { fill } from '../i18n/t';

export type PanelMessageId = keyof typeof panelMessages;

/** The catalogue string for `id`, with each `{name}` replaced by `values[name]`. */
export function tp(id: PanelMessageId, values?: Readonly<Record<string, string | number>>): string {
  return fill(panelMessages[id], values);
}

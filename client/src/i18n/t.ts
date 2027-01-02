import { messages, type MessageId } from './messages.en-GB';
import { fill } from './start';

export { fill };
export type { MessageId };

/** The catalogue string for `id`, with each `{name}` replaced by `values[name]`. Not for the initial JS: see `start.ts`. */
export function t(id: MessageId, values?: Readonly<Record<string, string | number>>): string {
  return fill(messages[id], values);
}

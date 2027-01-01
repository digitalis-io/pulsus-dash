/**
 * `t` for the modules of the initial JS, over the strings of the start alone (`messages.start.ts`). Every other module takes `t.ts`, which
 * knows all strings and would bring them into the initial JS: `on-demand-in-route` fails a build that has them there.
 */
import type { MessageId as AnyMessageId } from './messages.en-GB';
import { startMessages, type StartMessageId } from './messages.start';

export type { StartMessageId as MessageId };

/** `text` with each `{name}` replaced by `values[name]`. */
export function fill(text: string, values?: Readonly<Record<string, string | number>>): string {
  if (values === undefined) return text;
  return text.replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name: string) => {
    const v = values[name];
    return v === undefined ? whole : String(v);
  });
}

/** The string for `id`, with each `{name}` replaced by `values[name]`. */
export function t(id: StartMessageId, values?: Readonly<Record<string, string | number>>): string;
/** No call is this one: it has what the compiler says of an id that is, or may be, a string of the pages. */
export function t<K extends AnyMessageId>(
  id: K & {
    'not in messages.start.ts: move it there, or take t from i18n/t outside the initial JS': K;
  },
  values?: Readonly<Record<string, string | number>>,
): string;
export function t(id: StartMessageId, values?: Readonly<Record<string, string | number>>): string {
  return fill(startMessages[id], values);
}

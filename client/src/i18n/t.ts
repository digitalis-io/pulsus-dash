import { messages, type MessageId } from './messages.en-GB';

export type { MessageId };

/** `text` with each `{name}` replaced by `values[name]`. */
export function fill(text: string, values?: Readonly<Record<string, string | number>>): string {
  if (values === undefined) return text;
  return text.replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name: string) => {
    const v = values[name];
    return v === undefined ? whole : String(v);
  });
}

/** The catalogue string for `id`, with each `{name}` replaced by `values[name]`. */
export function t(id: MessageId, values?: Readonly<Record<string, string | number>>): string {
  return fill(messages[id], values);
}

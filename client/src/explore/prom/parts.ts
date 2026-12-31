/** Parts of a label's value that a new label can be made of, in words, and what is written for each (T09 §4.9). */
import type { PromStepMessage } from '../../i18n/messages.promSteps';

export type PartId = Extract<PromStepMessage, `part.${string}`>;

/** Each takes what is in its brackets. */
export const PARTS: readonly (readonly [PartId, string])[] = [
  ['part.whole', '(.*)'],
  ['part.firstDash', '([^-]*).*'],
  ['part.lastDash', '(.*)-[^-]*'],
  ['part.twoDash', '(.*)-[^-]*-[^-]*'],
  ['part.afterDash', '.*-([^-]*)'],
  ['part.colon', '([^:]*).*'],
  ['part.dot', '([^.]*).*'],
  ['part.slash', '.*/([^/]*)'],
];

export const partOf = (pattern: string, write: string): PartId =>
  (write === '$1' && PARTS.find(([, p]) => p === pattern)?.[0]) || 'part.own';

/** What a value gives; null: it doesn't fit. `undefined`: nobody can tell here. */
export function relabelled(
  value: string,
  pattern: string,
  write: string,
): string | null | undefined {
  try {
    const m = new RegExp(`^(?:${pattern})$`, 's').exec(value);
    if (m === null) return null;
    return write.replace(/\$(?:(\d+)|\{(\w+)\}|\$)/g, (whole, n?: string, name?: string) => {
      if (whole === '$$') return '$';
      return (n ?? name) === undefined
        ? ''
        : (m[Number(n ?? name)] ?? m.groups?.[name ?? ''] ?? '');
    });
  } catch {
    return undefined;
  }
}

/** Whether the database takes a text for no pattern. */
export const isNoPattern = (_pattern: string): boolean => false;

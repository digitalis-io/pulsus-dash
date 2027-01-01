/** Parts of a label's value that a new label can be made of, in words, and what is written for each (T09 §4.9). */
import type { PromStepMessage } from '../../i18n/messages.promSteps';
import { matcherOf } from '../../security/matcher';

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

/** Whether the database takes a text for no pattern, as far as that is sure here. */
export const isNoPattern = (pattern: string): boolean => matcherOf(pattern) === 'wrong';

const MOST_STEPS = 500_000;

/** What a value gives; null: it doesn't fit. `undefined`: nobody can tell here. */
export function relabelled(
  value: string,
  pattern: string,
  write: string,
): string | null | undefined {
  const here = matcherOf(pattern, { dotAll: true });
  if (typeof here === 'string') return undefined;
  const budget = { left: MOST_STEPS };
  const groups = here.groupsOf(value, budget);
  if (budget.left < 0) return undefined;
  if (groups === null) return null;
  // A name goes on as far as it can: `$1x` is the group "1x", which there is none of.
  return write.replace(
    /\$(?:\$|\{([\p{L}\p{Nd}_]+)\}|([\p{L}\p{Nd}_]+))/gu,
    (whole, braced?: string, bare?: string) => {
      const name = braced ?? bare;
      if (whole === '$$' || name === undefined) return '$';
      return groups.get(name) ?? '';
    },
  );
}

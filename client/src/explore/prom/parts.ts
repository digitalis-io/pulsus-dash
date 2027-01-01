/** Parts of a label's value that a new label can be made of, in words, and what is written for each (T09 §4.9). */
import type { PromStepMessage } from '../../i18n/messages.promSteps';
import { canTry } from '../../security/patternShape';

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

/** What only the database's patterns have, but for flags at the start and names of groups. */
const ONLY_THERE = /\\[QEAzCpP]|\[\[:|\(\?[A-Za-z-]+[:)]/;
const FLAGS = /^\(\?([ims]+)\)/;
/** What they don't have: a look ahead or behind, and the same text once more. */
const NOT_THERE = /\(\?<?[=!]|\\[1-9]/;
const plain = (pattern: string) => pattern.replaceAll('\\\\', '').replace(FLAGS, '');

/** The pattern as the browser reads it; null when it can't, or would read it otherwise. */
function patternHere(pattern: string): RegExp | null {
  if (ONLY_THERE.test(plain(pattern)) || NOT_THERE.test(plain(pattern))) return null;
  const [start = '', flags = ''] = FLAGS.exec(pattern) ?? [];
  try {
    const rest = pattern.slice(start.length).replaceAll('(?P<', '(?<');
    return new RegExp(`^(?:${rest})$`, [...new Set(`s${flags}`)].join(''));
  } catch {
    return null;
  }
}

/** Whether the database takes a text for no pattern, as far as that is sure here. */
export const isNoPattern = (pattern: string): boolean =>
  NOT_THERE.test(plain(pattern)) ||
  (!ONLY_THERE.test(plain(pattern)) && patternHere(pattern) === null);

/** What a value gives; null: it doesn't fit. `undefined`: nobody can tell here. */
export function relabelled(
  value: string,
  pattern: string,
  write: string,
): string | null | undefined {
  // Nor one that the browser could take for ever over. Those of the list above have a repeat more and are as quick.
  const isOurs = value.length <= 1_000 && PARTS.some(([, p]) => p === pattern);
  if (!isOurs && !canTry(pattern.replace(FLAGS, '').replaceAll('(?P<', '(?<'), value))
    return undefined;
  const here = patternHere(pattern);
  if (here === null) return undefined;
  const m = here.exec(value);
  if (m === null) return null;
  // A name goes on as far as it can: `$1x` is the group "1x", which there is none of.
  return write.replace(
    /\$(?:\$|\{([\p{L}\p{Nd}_]+)\}|([\p{L}\p{Nd}_]+))/gu,
    (whole, braced?: string, bare?: string) => {
      const name = braced ?? bare;
      if (whole === '$$' || name === undefined) return '$';
      return (/^(?:0|[1-9]\d*)$/.test(name) ? m[Number(name)] : m.groups?.[name]) ?? '';
    },
  );
}

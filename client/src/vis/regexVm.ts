/**
 * The stored patterns of boards (#421; T28-002, T28 §7): those of the portable subset, which mean the same in the server, the
 * browser and the engine. They are matched by `security/matcher.ts`, as any pattern of a person is, never by the platform
 * `RegExp`. Here is only what the subset has: what the matcher takes beyond it is null, as the server refuses it.
 *
 * A letter; `\d \D \w \W \t \f \v` and escaped signs; a class, where `\D` and `\W` aren't known, nor `[:alpha:]`; a group with or
 * without `?:`; a repeat of up to 16 (R5). The rest of the rules is in `portableRegex.ts`.
 */
import { compiled, type Matcher } from '../security/matcher';

const SUBSET =
  /^(?:[^\\[\]{}(]|\((?!\?(?!:))|\\(?:[dDwWtfv]|[^A-Za-z0-9])|\{(?:\d|1[0-6])(?:,(?:\d|1[0-6])?)?\}|\[\^?(?=(\]?))\1(?:(?!\[:\^?\w+:\])[^\\\]]|\\(?:[dwtfv]|[^A-Za-z0-9]))*\])*$/u;
/** The longest pattern stays under it (R1, R5). */
const MOST_STATES = 10_000;
/** A subject is short, and a match linear in it. */
const FREE = { left: Infinity };

export type Program = Matcher;

function compile(p: string, isGroupless: boolean): Matcher | null {
  if (!SUBSET.test(p)) return null;
  const how = { dotAll: true, isGroupless, mostStates: MOST_STATES };
  const m = compiled(p, how);
  return typeof m === 'string' ? null : m;
}

/** The program of a pattern of the subset, or null for any other. */
export const compileRegex = (p: string): Program | null => compile(p, true);

/** `p` for `capture`, and how many capturing groups it has; null as `compileRegex`. */
export function compileCapture(
  p: string,
): { readonly program: Program; readonly groups: number } | null {
  const program = compile(p, false);
  return program === null ? null : { program, groups: program.groups };
}

/** Whether the whole of `s` matches (as `^(?:p)$`). */
export const fullMatch = (program: Program, s: string): boolean => program.isAll(s, FREE);

/** The first group of the leftmost match in `s`: null without a match, '' for a group that took no part in it. */
export const capture = (program: Program, s: string): string | null => program.firstGroup(s, FREE);

/**
 * Which patterns of a person may run in the browser. The sources' engines go through a text once; the browser's tries every
 * way, and for `(a+)+$` these double with each letter. Nothing is guessed here: a pattern runs only if it is one of two small
 * shapes, in which the ways can be counted. Each check is one pass over the pattern.
 */

const MOST_LETTERS = 1_000;

/** Texts with a `|` between them: letters and escaped signs, nothing that repeats or stands for another. */
const TEXT = String.raw`(?:[^\\^$.*+?()[\]{}|]|\\[^A-Za-z0-9])+`;
const TEXTS = new RegExp(`^${TEXT}(?:\\|${TEXT})*$`);

export interface Texts {
  /** A pattern of these texts alone. At one place it costs its own length at the most. */
  readonly source: string;
  readonly anyCase: boolean;
}

/** The texts that a pattern looks for, if it is a list of them and nothing else; else null. */
export function plainTexts(pattern: string): Texts | null {
  if (pattern.length > MOST_LETTERS) return null;
  const anyCase = pattern.startsWith('(?i)');
  const source = pattern
    .slice(anyCase ? 4 : 0)
    // What may stand before and after them isn't what is looked for.
    .replace(/^(?:\.\*\??)+|(?<!\\)(?:\.\*\??)+$/g, '')
    .replace(/^\((?:\?:)?([^]*)\)$/, '$1');
  return TEXTS.test(source) ? { source, anyCase } : null;
}

const GROUP = /\((?:\?:|\?<[A-Za-z]\w*>|(?!\?))/y;
const LETTER = /[^\\^$.*+?()[\]{}|]|\\[^A-Za-z0-9]/y;
const CLASS = /\.|\\[dDwWsS]|\[\^?(?:\\[dDwWsS]|\\[^A-Za-z0-9]|[^\]\\[])+\]/y;
const REPEAT = /[*+?]\??/y;
const MOST_REPEATS = 2;

/** What can be chosen in a pattern; null if it has anything but the pieces above, each after the other. */
function choicesIn(pattern: string): { readonly repeats: number; readonly ways: number } | null {
  let at = 0;
  const take = (r: RegExp): boolean => {
    r.lastIndex = at;
    if (!r.test(pattern)) return false;
    at = r.lastIndex;
    return true;
  };
  const whole = { ways: 1, isPlain: true };
  let group: typeof whole | null = null;
  let repeats = 0;
  let ways = 1;
  while (at < pattern.length) {
    const now = group ?? whole;
    if (take(GROUP)) {
      if (group !== null) return null;
      whole.isPlain = false;
      group = { ways: 1, isPlain: true };
    } else if (take(/\)/y)) {
      if (group === null || (group.ways > 1 && !group.isPlain)) return null;
      ways *= group.ways;
      group = null;
    } else if (take(/\|/y)) {
      now.ways++;
    } else {
      // A sign of a repeat that stands anywhere else, as behind a group, is no piece.
      if (!take(LETTER)) {
        if (!take(CLASS)) return null;
        now.isPlain = false;
      }
      if (take(REPEAT)) {
        now.isPlain = false;
        if (++repeats > MOST_REPEATS) return null;
      }
    }
  }
  if (group !== null || (whole.ways > 1 && !whole.isPlain)) return null;
  return { repeats, ways: ways * whole.ways };
}

const MOST_VALUE = 1_000;
/** Some ten milliseconds at the very worst. */
const MOST_STEPS = 4_000_000;
let last: { readonly pattern: string; readonly choices: ReturnType<typeof choicesIn> } | null =
  null;

/**
 * Whether a pattern may be tried on all of a label's value, from its beginning to its end.
 *
 * The worst case: each repeat takes 0 to n of the value's n letters, and each group one of its texts, so there are at most
 * (n + 1)^repeats × texts ways, and a way is at most the pattern's length of steps. With two repeats at the most that is the
 * square of the value's length, never more, and the product is held under a fixed number.
 */
export function canTry(pattern: string, value: string): boolean {
  if (pattern.length > MOST_LETTERS || value.length > MOST_VALUE) return false;
  // One pattern is tried on many values.
  if (last?.pattern !== pattern) last = { pattern, choices: choicesIn(pattern) };
  const { choices } = last;
  return (
    choices !== null &&
    (value.length + 1) ** choices.repeats * choices.ways * pattern.length <= MOST_STEPS
  );
}

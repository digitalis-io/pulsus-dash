/**
 * What a typed text is sent as (#888 D5; SRF-017, T07-031). A plain text is a picked value: the planner writes it
 * as itself where a string is compared, and quotes it in a regular expression. A pattern is sent as one closed
 * group, so that nothing typed joins the query's own expression: `a|b` in `web-$q` is `web-(?:a|b)`, and a `*`
 * after it repeats the whole. A text that would leave its group, or keep it open, is never sent. Pure.
 */
import type { VarValue } from '../api/types';

/** Why a pattern isn't one expression of its own: a message id's end (`variables.pattern.*`). */
export type PatternProblem = 'unclosed' | 'unopened' | 'escape' | 'repeat' | 'unsupported';

/** `s` without control characters, which no field can show; a half of a character is U+FFFD, as the wire has it. */
export const cleanText = (s: string): string =>
  s.replace(/\p{Cc}+/gu, '').replace(/\p{Cs}/gu, '\uFFFD');

/** The end of the class that opens at `s[at]`, or its problem. */
function classEnd(s: string, at: number): number | PatternProblem {
  let i = at + 1;
  if (s[i] === '^') i++;
  // First in a class it is a character.
  if (s[i] === ']') i++;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === ']') return i;
    if (c === '\\') i++;
    else if (c === '[') {
      // `[:alpha:]` is one item. Any other is a character to some engines, and a class in a class to others.
      const end = s[i + 1] === ':' ? s.indexOf(':]', i + 2) : -1;
      if (end < 0) return 'unsupported';
      i = end + 1;
    }
  }
  return 'unclosed';
}

/** `(?i)`, `(?i:`, `(?:`, `(?P<name>`: what may follow `(?`. The flag x, which makes a comment of `# )`, may not. */
const GROUP = /^\(\?(?:P?<[A-Za-z_]\w*>|[imsU-]*([:)]))/;

/**
 * Why `s` isn't a regular expression of its own, or null. It reads the structure alone: groups, classes and
 * escapes, as every engine that may run the query reads them. Whatever else is wrong in it the server says, and it stays
 * in the group.
 */
export function patternProblem(s: string): PatternProblem | null {
  let depth = 0;
  // Whether there is something that `*` could repeat.
  let some = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charAt(i);
    if (c === '\\') {
      const e = s.charAt(++i);
      if (e === '') return 'escape';
      // Up to `\E` everything would be text, the end of the group too.
      if (e === 'Q' || e === 'E') return 'unsupported';
      some = true;
    } else if (c === '[') {
      const end = classEnd(s, i);
      if (typeof end === 'string') return end;
      i = end;
      some = true;
    } else if (c === '(') {
      const kind = s[i + 1] === '?' ? GROUP.exec(s.slice(i)) : undefined;
      if (kind === null) return 'unsupported';
      if (kind !== undefined) i += kind[0].length - 1;
      if (kind?.[1] !== ')') depth++;
      some = false;
    } else if (c === ')') {
      if (--depth < 0) return 'unopened';
      some = true;
    } else if (c === '|') some = false;
    else if (c === '*' || c === '+' || c === '?') {
      if (!some) return 'repeat';
    } else some = true;
  }
  return depth === 0 ? null : 'unclosed';
}

/** What `text` is sent as; null: a pattern that isn't sent (`patternProblem`). */
export function textValue(text: string, pattern: boolean): VarValue | null {
  if (!pattern) return { values: [text] };
  return patternProblem(text) === null ? { all: `(?:${text})` } : null;
}

/** The typed pattern of a sent expression (a rule's `varAll`), or null when it is another one. */
export function readPattern(sent: string): string | null {
  if (!sent.startsWith('(?:') || !sent.endsWith(')') || sent.length < 4) return null;
  const text = sent.slice(3, -1);
  return patternProblem(text) === null ? text : null;
}

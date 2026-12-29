/**
 * The value mappings of a table's text column (T28-005): what each of its distinct texts shows, matched once however
 * many rows have it. A pattern runs in the linear VM (T28-002), on the whole text.
 */
import type { FieldMapping } from '../../engine/api';
import { MAX_SUBJECT, normaliseName, portableRegexIssue } from '../fields';
import { compileRegex, fullMatch, type Program } from '../regexVm';

/** A text that is a number as people write one: no exponent, and no leading zero, which an id has. */
const PLAIN_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

const programOf = ({ match: { kind, pattern } }: FieldMapping): Program | null =>
  kind !== 'regex' || pattern === undefined || portableRegexIssue(pattern)
    ? null
    : compileRegex(pattern);

/** For each of `texts` the first of `m` that takes it; an empty text is an empty cell. */
export function textLooks(
  texts: readonly string[],
  m: readonly FieldMapping[],
): readonly (FieldMapping | null)[] {
  const programs = m.map(programOf);
  return texts.map((text) => {
    const number = PLAIN_NUMBER.test(text) ? Number(text) : NaN;
    const subject = normaliseName(text);
    const short = subject.length <= MAX_SUBJECT || Array.from(subject).length <= MAX_SUBJECT;
    const hit = m.find(({ match: x }, i) => {
      if (x.kind === 'value') return number === x.value;
      if (x.kind === 'text') return text === x.text;
      const program = programs[i] ?? null;
      return program !== null && short && fullMatch(program, subject);
    });
    return hit ?? null;
  });
}

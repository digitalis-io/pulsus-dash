/**
 * What a source's text box becomes (#888 D5; SRF-017, T07-031). The source writes the text into a query as it is, so in
 * a pattern it is a pattern and elsewhere it is itself; a variable here is one of the two. It stays a variable where
 * every use can be sent and the saved text gives the source's query; else its text is written in. Pure.
 */
import { cleanText, patternProblem } from '../boards/textValue';
import { topAlternation } from './regex';

/** Where a query uses it: `whole` is a pattern of nothing else, `other` a place that takes no value. */
export type TextPlace = 'eq' | 're' | 'whole' | 'top' | 'other';
export interface TextUse {
  readonly name: string;
  readonly place: TextPlace;
}
export type TextKind = 'plain' | 'pattern' | 'text';

/** Numbers and durations: what the server writes outside strings. */
export const BARE = /^(0[xX][0-9a-fA-F]+|(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?|(\d+(ms|[smhdwy]))+)$/;

const MAX_RUNES = 200;

/** Whether a text variable can hold `value`. */
export const holdsText = (value: string): boolean =>
  Array.from(value).length <= MAX_RUNES && cleanText(value) === value;

/** What the text box with the saved `value` and these uses is: a variable of either kind, or its text. */
export function textKind(value: string, places: ReadonlySet<TextPlace>): TextKind {
  if (places.has('other') || !holdsText(value)) return 'text';
  const literal = places.has('eq') || places.has('top');
  if (places.has('re') || places.has('whole')) {
    // In a longer pattern the source's alternatives reach over all of it, and a typed text here is one unit.
    const reaches = places.has('re') && topAlternation(value);
    return literal || reaches || patternProblem(value) !== null ? 'text' : 'pattern';
  }
  return places.has('top') && !BARE.test(value) ? 'text' : 'plain';
}

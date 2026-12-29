/**
 * What a source's text box becomes (#888 D5; SRF-017, T07-031). The source writes the text into a query as it is, so in
 * a pattern it is a pattern and elsewhere it is itself; a variable here is one of the two. It stays a variable where
 * every use can be sent and the saved text gives the source's query; else its text is written in. Pure.
 */
import { cleanText, patternProblem } from '../boards/textValue';
import { closedToValues, unquote } from './refs';

/**
 * Where a query uses it: compared (`eq`), in a pattern as it is (`re`) or escaped (`quoted`), outside strings (`top`),
 * or where a text variable would not mean the same (`other`).
 */
export type TextPlace = 'eq' | 're' | 'quoted' | 'top' | 'other';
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

/** `s` as the source's format `regex` writes it. */
const escaped = (s: string): string => s.replace(/[\\^$*+?.()|[\]{}/]/g, '\\$&');

/** The text that the source's string in `quote` has for `value`, which it writes in before the string is read. */
export function sourceText(value: string, quote: string, regex: boolean): string {
  const s = regex ? escaped(value) : value;
  // One that is no string, such as `"\d"`, has no answer in the source: the text itself is what was meant.
  return unquote(s, quote) ?? s;
}

/** What comes at once after it repeats it. */
const REPEATS = /^([*+?]|\{\d+(,\d*)?\})/;
/** What a pattern reads and leaves nothing of: a quantifier after it repeats what is before it. */
const NOTHING = /^(\(\?[A-Za-z-]*\)|\\Q(\\E)?)+/;
/** A brace beside a value, which the server refuses there: it could be a count. */
const BRACE = { before: /\{$/, after: /^\\?\}/ };
/** An escape, a count or the head of a group that what follows can go on with. */
const OPEN_ESCAPE = /^\\(x[0-9A-Fa-f]?|x\{[^}]*|[pP](\{[^}]*)?|[0-7]{1,2})?$/;
const OPEN_COUNT = /^\{\d*(,\d*)?$/;
const HEAD = /^\(\?(P?<\w+>|[A-Za-z-]*[:)])/;

/** Whether something of `p` isn't at its end yet, and whether alternatives or flags of it are in no group. */
function structure(p: string): { readonly open: boolean; readonly reaches: boolean } {
  let depth = 0;
  let reaches = false;
  const open = { open: true, reaches };
  for (let i = 0; i < p.length; i++) {
    const c = p.charAt(i);
    if (c === '\\') {
      if (OPEN_ESCAPE.test(p.slice(i))) return open;
      if (p[++i] === 'Q') {
        i = p.indexOf('\\E', i) + 1;
        if (i === 0) return open;
      }
    } else if (c === '[') {
      if (p[i + 1] === '^') i++;
      if (p[i + 1] === ']') i++;
      for (i++; p[i] !== ']'; i++) {
        if (i >= p.length) return open;
        if (p[i] === '\\') i++;
        else if (p.startsWith('[:', i)) {
          const end = p.indexOf(':]', i + 2);
          if (end > 0) i = end + 1;
        }
      }
    } else if (c === '(') {
      const head = p[i + 1] === '?' ? HEAD.exec(p.slice(i)) : undefined;
      if (head === null) return open;
      i += (head?.[0].length ?? 1) - 1;
      if (head?.[0].endsWith(')') !== true) depth++;
      else if (depth === 0) reaches = true;
    } else if (c === ')') depth--;
    else if (c === '|') reaches ||= depth === 0;
    else if (c === '{' && OPEN_COUNT.test(p.slice(i))) return open;
  }
  return { open: false, reaches };
}

/** A string of a query that a text box stands in. */
export interface TextSpot {
  readonly quote: string;
  readonly place: 'eq' | 're';
  /** What the string has before and after it, decoded. */
  readonly before: string;
  readonly after: string;
  /** The source escapes it there for a regular expression. */
  readonly regex: boolean;
}

/**
 * The place of a text box with the saved `value` in a string: `other` where the source's query with that text, or with
 * any word, isn't ours. Ours keeps the text one unit of a pattern, and knows nothing of the string that it stands in.
 */
export function textPlace(value: string, at: TextSpot): TextPlace {
  if (value.includes(at.quote)) return 'other';
  const s = at.regex ? escaped(value) : value;
  if ((unquote(s, at.quote) ?? s) !== s) return 'other';
  if (at.place === 'eq') return at.regex ? 'other' : 'eq';
  const after = at.after.replace(NOTHING, '');
  if (structure(at.before).open || REPEATS.test(after)) return 'other';
  if (BRACE.before.test(at.before) || BRACE.after.test(after)) return 'other';
  // A plain text is found in the case it has, whatever flags are before it.
  if (at.regex) return /\(\?[A-Za-z]*i/.test(at.before) ? 'other' : 'quoted';
  if (at.before === '' && at.after === '') return 're';
  const own = structure(value);
  // After a brace that the text leaves open the server takes no other value.
  const joins = own.open || own.reaches || closedToValues(value) || REPEATS.test(value);
  return joins ? 'other' : 're';
}

/** What the text box with the saved `value` and these uses is: a variable of either kind, or its text. */
export function textKind(value: string, places: ReadonlySet<TextPlace>): TextKind {
  if (places.has('other') || !holdsText(value)) return 'text';
  const plain = places.has('eq') || places.has('top') || places.has('quoted');
  if (places.has('re')) return plain || patternProblem(value) !== null ? 'text' : 'pattern';
  return places.has('top') && !BARE.test(value) ? 'text' : 'plain';
}

/**
 * The title of a panel or section as people read it (#888 A3c, SRF-080): `$name` and `${name}` are what the
 * variable has picked. Pure. Whatever has no value to show stays as written, since the panel's body says what to
 * do: a variable that is unset, failed, waits for another or holds too much, a macro (`$__interval`), `$1`, and a
 * name the board doesn't know. An empty text of a text variable is "(empty)". A panel's description says the same of them (`shownText`, `pickedWords`; VIZ-152).
 */
import { t } from '../i18n/t';
import type { ShownState } from './boardRunContext';
import type { Selection } from './resolveVariables';
import { MAX_TITLE } from './spec';
import { tp } from './t';
import { referencedVariables, VARIABLE_REF } from './variableRefs';

/** The most characters of one variable in it. */
const MAX_PICKED = 60;
/** The values that are named; the rest are counted. */
const NAMED = 3;

/** Line breaks and other controls, and the characters that turn the direction of the text after them. */
const NOT_TEXT = /[\p{Cc}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]+/gu;

/** `s` with at most `max` characters, the last an ellipsis when some are gone. */
export function cutText(s: string, max: number): string {
  const all = Array.from(s);
  return all.length <= max ? s : `${all.slice(0, Math.max(0, max - 1)).join('')}…`;
}

/** `a`, `a, b, c +4` or "All"; of at most `max` characters, the count apart. */
function pickedText(s: Selection, max: number): string {
  if ('all' in s) return t('variables.all');
  const more = s.values.length > NAMED ? ` +${String(s.values.length - NAMED)}` : '';
  const names = s.values
    .slice(0, NAMED)
    .map((v) => plainWords(v))
    .join(', ');
  return cutText(names, max - more.length) + more;
}

/** `s` in one line, without what turns the direction of the text after it. */
export const plainWords = (s: string): string => s.replace(NOT_TEXT, ' ');

/** Null: nothing to show. */
function wordsOf(s: ShownState | undefined, max: number): string | null {
  // A listed All is All before its values are known, and when there are none.
  if (s?.selection === undefined || !['ready', 'loading', 'empty'].includes(s.kind)) return null;
  if (isEmptyText(s)) return '';
  const text = pickedText(s.selection, max);
  return text.trim() === '' ? null : text;
}

/** Whether `s` is of a text variable whose text is empty: a value like any other. */
const isEmptyText = (s: ShownState): boolean =>
  s.text !== undefined &&
  s.selection !== undefined &&
  'values' in s.selection &&
  s.selection.values[0] === '';

const inTitle = (s: ShownState | undefined): string | null => {
  if (s?.kind === 'loading' && s.selection === undefined) return '…';
  const words = wordsOf(s, MAX_PICKED);
  return words === '' ? tp('variables.emptyText') : words;
};
/**
 * No name is cut in a text: the value may stand in the address of a link, where a part of it is another address.
 * A variable whose list loads stays as written.
 */
const inText = (s: ShownState | undefined): string | null => wordsOf(s, Infinity);

type States = ReadonlyMap<string, ShownState>;

/** The words for each variable that `text` names and that has a value: for `renderMarkdown`, which writes them in. */
export function pickedWords(text: string, states: States): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const name of referencedVariables(text)) {
    const words = inText(states.get(name));
    if (words !== null) out.set(name, words);
  }
  return out;
}

const written = (text: string, of: (name: string) => string | null): string =>
  text.replace(
    VARIABLE_REF,
    (ref: string, braced?: string, bare?: string) => of(braced ?? bare ?? '') ?? ref,
  );

/** A plain text with the values of the variables in `states`, however long. */
export function shownText(text: string, states: States): string {
  return written(text, (name) => inText(states.get(name)));
}

/** `title` with the values of the variables in `states`; the same string when it shows none. */
export function shownTitle(title: string, states: States): string {
  if (!title.includes('$')) return title;
  const text = written(title, (name) => inTitle(states.get(name)));
  return text === title ? title : cutText(text, MAX_TITLE);
}

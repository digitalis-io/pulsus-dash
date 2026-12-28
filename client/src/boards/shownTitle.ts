/**
 * The title of a panel or section as people read it (#888 A3c, SRF-080): `$name` and `${name}` are what the
 * variable has picked. Pure. Whatever has no value to show stays as written, since the panel's body says what to
 * do: a variable that is unset, failed, waits for another or holds too much, a macro (`$__interval`), `$1`, and a
 * name the board doesn't know.
 */
import { t } from '../i18n/t';
import type { ShownState } from './boardRunContext';
import type { Selection } from './resolveVariables';
import { MAX_TITLE } from './spec';
import { VARIABLE_REF } from './variableRefs';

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

/** `a`, `a, b, c +4` or "All". */
function pickedText(s: Selection): string {
  if ('all' in s) return t('variables.all');
  const more = s.values.length > NAMED ? ` +${String(s.values.length - NAMED)}` : '';
  const names = s.values
    .slice(0, NAMED)
    .map((v) => v.replace(NOT_TEXT, ' '))
    .join(', ');
  return cutText(names, MAX_PICKED - more.length) + more;
}

function textOf(s: ShownState | undefined): string | null {
  // A listed All is All before its values are known, and when there are none.
  if (s?.kind === 'loading' && s.selection === undefined) return '…';
  if (s?.selection === undefined || !['ready', 'loading', 'empty'].includes(s.kind)) return null;
  const text = pickedText(s.selection);
  return text.trim() === '' ? null : text;
}

/** `title` with the values of the variables in `states`; the same string when it shows none. */
export function shownTitle(title: string, states: ReadonlyMap<string, ShownState>): string {
  if (!title.includes('$')) return title;
  const text = title.replace(
    VARIABLE_REF,
    (ref: string, braced?: string, bare?: string) =>
      textOf(states.get(braced ?? bare ?? '')) ?? ref,
  );
  return text === title ? title : cutText(text, MAX_TITLE);
}
export const shownText = (_s: string, _states: ReadonlyMap<string, ShownState>): string => '';
export const pickedWords = (
  _s: string,
  _states: ReadonlyMap<string, ShownState>,
): ReadonlyMap<string, string> => new Map();

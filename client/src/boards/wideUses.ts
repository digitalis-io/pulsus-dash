/**
 * Where `.+` may stand for the values a variable lists (#888 A3f, SRF-017): only as the entire value of a
 * `=~` matcher in a selector, where it finds every series with the label. Elsewhere it isn't simply wider:
 * `!~".+"` finds only series without the label, and a line filter takes every line. Read by the planner
 * mirrors' scanners, so this is a chunk of its own (`wideLoader.ts`): a board needs it only for a list
 * that can't be sent.
 */
import { varUses as logVarUses } from '../api/stub/logsPlan';
import { varUses as promVarUses } from '../api/stub/plan';
import { Tracker } from '../api/stub/vars';
import type { QueryLang } from '../api/types';

const varUses = (lang: QueryLang, text: string, name: string) =>
  lang === 'logql'
    ? logVarUses(text, name, new Tracker(true))
    : promVarUses(text, name, new Tracker(false));

/** Whether every use of variable `name` in `text` is the entire value of a `=~` matcher. */
export const wideUse = (lang: QueryLang, text: string, name: string): boolean =>
  varUses(lang, text, name).every((u) => u.whole && u.op === '=~');

/** The number of uses of variable `name` in `text`. */
export const usesOf = (lang: QueryLang, text: string, name: string): number =>
  varUses(lang, text, name).length;

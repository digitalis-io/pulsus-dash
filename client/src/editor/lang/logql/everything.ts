/**
 * The query for the lines of everything (T07-042), as the server gives it: `{L=~".+", L!="big"}`. Its matchers are *set for the
 * person*: they come into a query that has no place to look in, and go when a place of its own comes (T09-030).
 */
import type { Splice } from '../change';
import { readQuery, selects, type Condition, type LogQuery } from './read';

const STAGE = /^(?:\||![=~])/;

const isAny = (c: Condition) => c.op === '=~' && c.value.text === '.+';
const matchers = (q: LogQuery): readonly Condition[] =>
  (q.selector?.items ?? []).filter((m) => m.kind === 'condition');

/** Whether the query begins with a stage, as `|= "x"` does. */
const beginsWithStage = (q: LogQuery): boolean =>
  q.kind === 'hand' && STAGE.test(q.text.slice(q.stages[0]?.from));

/** Whether it is a query for lines, or the rest of one, without a label that has a value. */
export const lacksPlace = (q: LogQuery): boolean =>
  q.kind === 'empty' || beginsWithStage(q) || (q.kind === 'lines' && !selects(q.selector));

/** Whether it may be about everything: some label has any value. */
export const mayBeEverything = (q: LogQuery): boolean => matchers(q).some(isAny);

/** The matchers of a query that are those of `everything`; none when it isn't about everything. */
export function setIn(q: LogQuery, everything: string): readonly Condition[] {
  const all = matchers(readQuery(everything));
  const is = (a: Condition, b: Condition) =>
    a.name === b.name && a.op === b.op && a.value.text === b.value.text;
  const own = matchers(q).filter((m) => all.some((a) => is(a, m)));
  return own.some(isAny) ? own : [];
}

/** What puts `everything` into a query without a place; null where there is none to put it in. */
export function placeIn(q: LogQuery, everything: string): Splice | null {
  if (!lacksPlace(q)) return null;
  const { selector, stages } = q;
  if (selector === null) {
    const to = stages[0]?.from ?? q.text.length;
    return { from: 0, to, insert: stages.length === 0 ? everything : `${everything} ` };
  }
  if (!selector.closed) return null;
  const inner = matchers(readQuery(everything))
    .map((m) => everything.slice(m.from, m.to))
    .join(', ');
  const [first] = selector.items;
  return {
    from: selector.from + 1,
    to: first?.from ?? selector.to - 1,
    insert: first === undefined ? inner : `${inner}, `,
  };
}

/** The text with `everything` put in; null when it has a place, or nothing can be put in. */
export function inEverything(text: string, everything: string): string | null {
  const s = placeIn(readQuery(text), everything);
  return s === null ? null : text.slice(0, s.from) + s.insert + text.slice(s.to);
}

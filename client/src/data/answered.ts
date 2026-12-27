/**
 * Which question an answer was given to (#888): a refresh shows the older answer until its own is in,
 * and "No data" stays with it; the same words over a new range, query, variable or filter would tell
 * of something nobody has answered yet.
 */
import { useEffect } from 'react';

const ASKED = new WeakMap<object, string>();

/**
 * True when `answer` is one to `question`: its own run's (`own`), or an older one that was asked the
 * same. `question` holds all but the moment: the text, the variables or filters, and the range as
 * written (`now-1h`), so a refresh keeps it and a new range doesn't.
 */
export function useAnswers(answer: object | null, own: boolean, question: string): boolean {
  useEffect(() => {
    if (own && answer !== null) ASKED.set(answer, question);
  }, [answer, own, question]);
  return answer !== null && (own || ASKED.get(answer) === question);
}

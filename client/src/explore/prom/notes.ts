/** What the page says of its queries beside their lines: why one shows nothing, and what an earlier time hasn't. Pure. */
import { count, tq } from '../../i18n/messages.promPage';
import type { PromQuery } from '../../state/promParams';
import { errorView, refusalText } from '../statusText';
import type { ExploreRun } from '../useExploreRun';
import type { coverageOf } from './several';
import { answerOf, isFilled } from './useSeveral';

export interface Note {
  readonly text: string;
  readonly isWrong: boolean;
}

/** Why a query among others shows nothing; null: it does, or nobody knows yet. */
export function noteOf(q: PromQuery, run: ExploreRun, isRun: boolean): Note | null {
  if (!isFilled(q) || q.hidden) return null;
  if (!isRun) return { text: tq('query.unread'), isWrong: false };
  const error = run.refusal !== null ? refusalText(run.refusal) : errorView(run.error, [])?.text;
  if (error !== undefined) return { text: error, isWrong: true };
  const shown = answerOf(run, q.text);
  if (shown?.text !== q.text) return null;
  if (shown.result.kind === 'string') return { text: tq('query.text'), isWrong: false };
  return shown.result.kind === 'series' && shown.result.series.length === 0 && run.settled
    ? { text: tq('query.empty'), isWrong: false }
    : null;
}

/** What one of the two times hasn't, of `lines` lines now; empty: they have the same. */
export function missedWords(
  missing: ReturnType<typeof coverageOf>,
  lines: number,
  cmp: string,
): string {
  const { without, gone } = missing;
  if (without === lines && gone === 0) return tq('earlier.none', { cmp });
  return [
    ...(without === 0 ? [] : [tq('earlier.some', { cmp, n: count(without), all: count(lines) })]),
    ...(gone === 0
      ? []
      : [
          gone === 1
            ? tq('earlier.gone.one', { cmp })
            : tq('earlier.gone', { cmp, n: count(gone) }),
        ]),
  ].join(' ');
}

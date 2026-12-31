/** What the page says of its queries beside their lines: why one shows nothing, and what an earlier time hasn't. Pure. */
import { count, tq } from '../../i18n/messages.promPage';
import { errorView, refusalText } from '../statusText';
import type { ExploreRun } from '../useExploreRun';
import type { DrawnQuery } from './nowDrawn';
import type { Drawing } from './useDrawing';

export interface Note {
  readonly text: string;
  readonly isWrong: boolean;
}

/** Why a query among others shows nothing; null: it does, or nobody knows yet. */
export function noteOf(q: DrawnQuery, run: ExploreRun): Note | null {
  if (q.state === 'unrun') return { text: tq('query.unread'), isWrong: false };
  if (q.state === 'failed') {
    const text = run.refusal !== null ? refusalText(run.refusal) : errorView(run.error, [])?.text;
    return text === undefined ? null : { text, isWrong: true };
  }
  if (q.shown?.text !== q.text) return null;
  const { result } = q.shown;
  if (result.kind === 'string') return { text: tq('query.text'), isWrong: false };
  return result.kind === 'series' && result.series.length === 0 && run.settled
    ? { text: tq('query.empty'), isWrong: false }
    : null;
}

/** What one of the two times hasn't; empty: they have the same. */
export function missedWords(missing: NonNullable<Drawing['missing']>, cmp: string): string {
  const { without, gone, all } = missing;
  if (without === all && gone === 0) return tq('earlier.none', { cmp });
  return [
    ...(without === 0 ? [] : [tq('earlier.some', { cmp, n: count(without), all: count(all) })]),
    ...(gone === 0
      ? []
      : [
          gone === 1
            ? tq('earlier.gone.one', { cmp })
            : tq('earlier.gone', { cmp, n: count(gone) }),
        ]),
  ].join(' ');
}

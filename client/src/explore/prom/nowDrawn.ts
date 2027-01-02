/**
 * What the page draws of each query now (T09 §4.9), made here alone. The chart, a limit, the number that one begins with, an
 * alert and a panel of a board all go by it, so none of them says something of a query that the chart doesn't show. Pure.
 */
import type { PromQuery } from '../../state/promParams';
import type { VisKind } from '../../vis/autovis';
import type { PanelUnits } from '../../vis/units';
import type { ExploreRun, RunOutcome } from '../useExploreRun';
import { reading } from './asked';
import type { Merged, Scales } from './several';
import { drawnUnits } from './valueUnit';

/** Something has been chosen or typed for it. */
export const isFilled = (q: Pick<PromQuery, 'text'>): boolean => q.text.trim() !== '';
/** The chart is of more than one, those that are hidden included: its lines have letters, and nothing moves when one is hidden. */
export const isOfSeveral = (queries: readonly Pick<PromQuery, 'text'>[]): boolean =>
  queries.filter(isFilled).length > 1;

/**
 * `unrun`: it has no metric, and nobody asked for it. `reading`: what is asked now, by text, rate, range and filters, has no
 * answer yet. `stopped`: nor will it have one, as somebody ended the read. `answered`: it has, also while a refresh is out.
 */
export type Progress = 'blank' | 'hidden' | 'unrun' | 'reading' | 'stopped' | 'failed' | 'answered';

export interface QueryNow {
  /** Its place among the queries. */
  readonly at: number;
  readonly letter: string;
  readonly text: string;
  /** False: a bare counter is drawn as it is. */
  readonly rate: boolean;
  readonly state: Progress;
  /** What the chart has of it: its last answer stays while the next is out. Null: nothing. */
  readonly shown: RunOutcome | null;
  /** `shown` is an answer to this text and rate, if maybe of another time: its unit is that of the query. */
  readonly isOwn: boolean;
  /** Of `shown`; null: there is none. */
  readonly units: PanelUnits | null;
}

export interface DrawnQuery extends QueryNow {
  /** The axis of its numbers; where the kind has one axis, `right` is another unit than the first one's. Null: none are drawn. */
  readonly side: 'left' | 'right' | null;
  /** A number of the axis on the left, such as a limit, is known to be about it. */
  readonly takesLimit: boolean;
}

export interface DrawnNow {
  /** The kind of chart; null: nothing is drawn. */
  readonly kind: VisKind | null;
  readonly queries: readonly DrawnQuery[];
}

function stateOf(q: PromQuery, run: ExploreRun, isRun: boolean): Progress {
  if (!isFilled(q)) return 'blank';
  if (q.hidden) return 'hidden';
  if (!isRun) return 'unrun';
  if (run.error !== null || run.refusal !== null) return 'failed';
  if (run.answers) return 'answered';
  return run.stopped ? 'stopped' : 'reading';
}

/** Whether what a run shows is an answer to the text and rate of `q`. */
function isOwnAnswer(q: PromQuery, { shown, answers }: ExploreRun): boolean {
  if (shown?.text !== q.text) return false;
  const { rateCandidate, rateApplied } = shown.planned;
  return answers || !rateCandidate || rateApplied !== q.raw;
}

/** Each query with what its run has. `runs`: whether each is run. */
export function queriesNow(
  queries: readonly PromQuery[],
  each: readonly ExploreRun[],
  runs: readonly boolean[],
  saidUnit: (metric: string) => string,
): readonly QueryNow[] {
  const isSeveral = isOfSeveral(queries);
  return queries.flatMap((q, at) => {
    const run = each[at];
    if (run === undefined) return [];
    const state = stateOf(q, run, runs[at] === true);
    const isOwn = isOwnAnswer(q, run);
    const isGone =
      state === 'blank' ||
      state === 'hidden' ||
      // Among others the lines of another question go once its own has failed.
      (isSeveral && state === 'failed' && !isOwn);
    const shown = isGone ? null : run.shown;
    const units =
      shown === null
        ? null
        : drawnUnits(reading(shown.text), saidUnit, 'line', shown.planned.rateApplied);
    const { letter, text, raw } = q;
    return [{ at, letter, text, rate: !raw, state, shown, isOwn: isOwn && !isGone, units }];
  });
}

/**
 * The same with where each stands. `several`: the lines of several queries and their axes; null: there is one, drawn in
 * `units`.
 */
export function drawnNow(
  queries: readonly QueryNow[],
  kind: VisKind | null,
  units: PanelUnits,
  several: { readonly merged: Merged; readonly scales: Scales } | null,
): DrawnNow {
  const isAlone = !isOfSeveral(queries);
  // The unit of the axis on the left is that of the first query that is drawn: until that is read, nobody knows it.
  let isKnown: boolean | null = null;
  const out = queries.map((q): DrawnQuery => {
    const has = kind !== null && q.shown !== null && q.shown.result.kind !== 'string';
    const nth = several?.merged.measures.findIndex((m) => m.at === q.at) ?? -1;
    const side = !has
      ? null
      : isAlone
        ? 'left'
        : nth < 0
          ? null
          : several?.scales.onRight[nth] === true
            ? 'right'
            : 'left';
    if ((q.state === 'reading' || q.state === 'stopped') && !q.isOwn) isKnown ??= false;
    else if (side !== null) isKnown ??= true;
    return {
      ...q,
      units: isAlone && q.shown !== null ? units : q.units,
      side,
      takesLimit: isKnown === true && q.isOwn && side === 'left',
    };
  });
  return { kind, queries: out };
}

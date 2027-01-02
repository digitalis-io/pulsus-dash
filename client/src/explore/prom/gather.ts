/** What puts all series of a query together, where there are too many to show (T09 §4.9). Pure. */
import { drawnAs, type Facts } from '../../editor/lang/promql/facts';
import type { PromEdit } from '../../editor/lang/promql/edit';
import type { PromReading } from '../../editor/lang/promql/read';
import { isTwoSided } from '../../editor/lang/promql/sense';
import { isCounterFn } from '../../editor/lang/promql/work';
import type { PlannedTop } from '../../data/decode';
import type { DrawnQuery } from './nowDrawn';

export type GatherWay = 'sum' | 'avg' | 'le';

/** What leaves amounts amounts: it adds them up, or takes some of them as they are. */
const ADDS: ReadonlySet<string> = new Set([
  'sum',
  'count',
  'topk',
  'bottomk',
  'limitk',
  'limit_ratio',
]);

/** Amounts add up, and the buckets of a histogram each with its like; levels, shares and percentiles have an average. */
export function gatherWay(r: PromReading, facts: Pick<Facts, 'typeOf'>): GatherWay {
  const nodes = r.steps.map((s) => s.node);
  if (nodes.some((n) => isTwoSided(n) || (n.kind === 'call' && n.fn === 'histogram_quantile')))
    return 'avg';
  // The highest or an average of some isn't an amount: many of them don't add up to one.
  if (nodes.some((n) => n.kind === 'aggregate' && !ADDS.has(n.fn))) return 'avg';
  const kinds = r.selectors.map((s) => drawnAs(s.metric, facts));
  if (kinds.includes('bucket')) return 'le';
  return kinds.includes('counter') || nodes.some(isCounterFn) ? 'sum' : 'avg';
}

/** The step of + Function, round the whole: what the query has added up by labels itself stays. */
export const gatherEdit = (way: GatherWay): PromEdit => ({
  do: 'add',
  fn: way === 'avg' ? 'avg' : 'sum',
  arg: { again: true, ...(way === 'le' ? { labels: ['le'] } : {}) },
});

/** The cut of what shows of a query, when it is of its text now. */
export const cutOf = (q: DrawnQuery | undefined): PlannedTop | undefined =>
  q?.shown?.text === q?.text ? q?.shown?.planned.top : undefined;

/** The query that the button is about: the one in hand when it was cut, else the first that was; -1: none. */
export function cutAt(queries: readonly DrawnQuery[], hand: number): number {
  const mine = queries.find((q) => q.at === hand && cutOf(q) !== undefined);
  return (mine ?? queries.find((q) => cutOf(q) !== undefined))?.at ?? -1;
}

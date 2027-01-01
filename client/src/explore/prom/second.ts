/** Two metrics together (T09 §4.9): what the second one is asked for, and what must be known before the press. */
import type { PromMatcher } from '../../api/promBrowse';
import type { FnArg } from '../../editor/lang/promql/args';
import { isGrouped, isUnderPercentile } from '../../editor/lang/promql/group';
import type { PromReading } from '../../editor/lang/promql/read';
import { parentsOf } from '../../editor/lang/promql/rewrite';
import { outerGroup } from '../../editor/lang/promql/work';
import { matchersOf } from './asked';
import type { PairingNeed } from './facts';
import type { Metric } from './metrics';

/**
 * The metrics to choose from, of those listed: first those of the same family. Of a histogram its count and its sum, which are
 * one number each.
 */
export function seconds(
  listed: readonly Metric[],
  kin: readonly Metric[],
  first: string,
): readonly Metric[] {
  const all = new Map<string, Metric>();
  for (const m of [...kin, ...listed]) {
    const ends = m.type === 'histogram' ? ['_count', '_sum'] : [];
    const names = m.parts.length === 0 ? ends.map((e) => m.name + e) : m.parts;
    const parts = names.filter((name) => !name.endsWith('_bucket'));
    const own =
      m.type !== 'histogram' || m.name.endsWith('_bucket')
        ? [m]
        : parts.map((name): Metric => ({ ...m, name, type: 'counter', series: null, parts: [] }));
    for (const x of own) if (x.name !== first && !all.has(x.name)) all.set(x.name, x);
  }
  return [...all.values()];
}

/** The filters of the first metric that the second one can have too. */
export const filtersFor = (r: PromReading, labels: readonly string[]): readonly PromMatcher[] =>
  matchersOf(r.selectors[0]).filter((m) => labels.includes(m.label));

/** The labels that the lines are named by when they are added up; null when they aren't. */
export function groupedBy(r: PromReading): readonly string[] | null {
  if (r.root === null || !isGrouped(r.root)) return null;
  const g = outerGroup(r.root);
  const isPercent = g !== null && isUnderPercentile(parentsOf(r.root), g);
  return (g?.grouping?.names ?? []).filter((l) => !isPercent || l !== 'le');
}

/** What is asked of the source about the two; null when nothing has to pair. */
export function pairAsk(
  r: PromReading,
  second: { readonly metric: string; readonly filters: readonly PromMatcher[] },
  labels: readonly string[],
): PairingNeed | null {
  const [first] = r.selectors;
  if (first?.metric == null || first.metric === second.metric) return null;
  const groups = groupedBy(r);
  const on = groups?.filter((l) => labels.includes(l));
  // One line on each side needs no label.
  if (on?.length === 0) return null;
  return {
    metric: first.metric,
    matchers: matchersOf(first),
    with: { metric: second.metric, matchers: second.filters },
    ...(on === undefined ? {} : { on }),
  };
}

export const argOf = (
  r: PromReading,
  second: { readonly metric: string; readonly filters: readonly PromMatcher[] },
  addUp: boolean,
): FnArg => {
  const isSame = r.selectors[0]?.metric === second.metric;
  return {
    metric: second.metric,
    ...(second.filters.length === 0 ? {} : { filters: second.filters }),
    // Each line would meet itself.
    ...(addUp || (isSame && groupedBy(r) === null) ? { addUp: true } : {}),
  };
};

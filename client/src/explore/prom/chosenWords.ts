/** What is chosen in each of the four lists, in a few words: on the strip, and on the tabs of a phone (SRF-093). */
import { functionOf } from '../../editor/lang/promql/functions';
import {
  childrenOf,
  isNumber,
  type PromNode,
  type PromReading,
  type Selector,
} from '../../editor/lang/promql/read';
import { PICKS } from '../../editor/lang/promql/work';
import { tq } from '../../i18n/messages.promPage';
import { filtersOf, groupsOf, type Asked } from './asked';
import type { Row } from './view';
import { conditionWords } from './words';

export interface ChosenWords {
  readonly metric: string;
  readonly label: string;
  readonly value: string;
  readonly function: string;
}

/** The function of a row, as its row names it. */
export const rowName = (row: Row): string =>
  row.fn === 'time_since' || row.isWhole ? functionOf(row.fn ?? 'sum').name : row.step.fn;

/** The labels that a query is added up without. */
function leftOutOf(n: PromNode | null): readonly string[] {
  if (n === null || isNumber(n)) return [];
  if (n.kind === 'aggregate' && !PICKS.has(n.fn))
    return n.grouping?.how === 'without' ? n.grouping.names.filter((l) => l !== 'le') : [];
  return leftOutOf(childrenOf(n).find((k) => !isNumber(k)) ?? null);
}

/** "service is cart or edge", "service is not cart", "service starts with c". */
export function filterWords({ label, is, not, other }: Asked): readonly string[] {
  return [
    ...(is.length === 0 ? [] : [`${label} is ${is.join(' or ')}`]),
    ...(not.length === 0 ? [] : [`${label} is not ${not.join(' or ')}`]),
    ...other.map((m) => {
      const words = conditionWords(m);
      // A list of values with "missing" among them has no verb of its own.
      const isList = m.values !== null && m.values.length > 1;
      return `${label} ${isList ? 'is ' : ''}${words}`;
    }),
  ];
}

/** `nameIn`: a metric as its list has it. `steps`: the functions, by name. */
export function chosenWords(
  r: PromReading,
  selectors: readonly Selector[],
  nameIn: (metric: string) => string,
  steps: readonly string[],
): ChosenWords {
  // By hand, and not to be taken apart.
  if (r.deep || (r.root === null && r.text.trim() !== '')) {
    const hand = tq('said.hand');
    return { metric: hand, label: hand, value: hand, function: hand };
  }
  const named = selectors.some(
    (s) => s.metric === null && s.matchers.some((m) => m.label === '__name__'),
  );
  const metrics = new Set(selectors.flatMap((s) => (s.metric === null ? [] : [nameIn(s.metric)])));
  const by = groupsOf(r.root);
  const without = by.length > 0 ? [] : leftOutOf(r.root);
  const values = [...filtersOf(selectors).values()].flatMap(filterWords);
  return {
    metric: [...metrics].join(', ') || tq(named ? 'said.hand' : 'said.metric'),
    label:
      by.length > 0
        ? tq('said.by', { labels: by.join(', ') })
        : without.length > 0
          ? tq('said.without', { labels: without.join(', ') })
          : tq('said.ungrouped'),
    value: values.join(', ') || tq('said.any'),
    function: steps.join(', ') || tq('said.none'),
  };
}

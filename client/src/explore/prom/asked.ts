/** What a PromQL text asks for, as the lists beside it show it: metrics, filters, groups and functions. */
import type { PromMatcher } from '../../api/promBrowse';
import type { AutoStep, MetricKind } from '../../editor/lang/promql/edit';
import { FN_IDS, functionOf, type FnId } from '../../editor/lang/promql/functions';
import {
  childrenOf,
  isNumber,
  readProm,
  type Matcher,
  type PromNode,
  type PromReading,
  type Selector,
  type Step,
} from '../../editor/lang/promql/read';

/** Texts read last: the query line, the lists and the page ask about the same ones, up to six. */
const read: PromReading[] = [];
const LAST = 12;

/** `readProm`, once for a text. */
export function reading(text: string): PromReading {
  const old = read.find((r) => r.text === text);
  if (old !== undefined) return old;
  const r = readProm(text);
  read.unshift(r);
  read.length = Math.min(read.length, LAST);
  return r;
}

/** The selectors that the lists are about: the one chosen, else all. */
export const chosen = (r: PromReading, at: number | null): readonly Selector[] => {
  const one = at === null ? undefined : r.selectors[at];
  return one === undefined ? r.selectors : [one];
};

/** The name of the metric's own label. */
const NAME = '__name__';

/** A selector that names its metric, also by a pattern. */
export const isNamed = (s: Selector): boolean =>
  s.metric !== null || s.matchers.some((m) => m.label === NAME);

/** The filters of a selector as the server takes them; what only a board could fill in isn't sent. */
export const matchersOf = (s: Selector | undefined): readonly PromMatcher[] =>
  (s?.matchers ?? []).flatMap((m) =>
    m.value === null || m.variable || (m.label === NAME && s?.metric !== null)
      ? []
      : [{ label: m.label, op: m.op, value: m.value }],
  );

/** Whether a query runs by itself: every selector has a metric. One without is asked for with Run. */
export const isWhole = (r: PromReading): boolean => r.selectors.every(isNamed);
/** A selector that selects everything is never sent. */
export const isBlank = (r: PromReading): boolean =>
  r.selectors.some((s) => s.metric === null && s.matchers.length === 0);

export interface Asked {
  readonly label: string;
  /** Values ticked, in all of the selectors. */
  readonly is: readonly string[];
  readonly not: readonly string[];
  /** Any other condition, such as a pattern. */
  readonly other: readonly Matcher[];
}

/** The conditions on each label, in the order of the text. */
export function filtersOf(all: readonly Selector[]): ReadonlyMap<string, Asked> {
  const out = new Map<string, Asked>();
  for (const s of all) {
    for (const m of s.matchers) {
      if (m.label === NAME) continue;
      const old = out.get(m.label) ?? { label: m.label, is: [], not: [], other: [] };
      const add = (list: readonly string[]) => [...new Set([...list, ...(m.values ?? [])])];
      const plain = m.values !== null && !m.values.includes('');
      const positive = m.op === '=' || m.op === '=~';
      out.set(
        m.label,
        !plain
          ? old.other.some((o) => o.op === m.op && o.value === m.value)
            ? old
            : { ...old, other: [...old.other, m] }
          : positive
            ? { ...old, is: add(old.is) }
            : { ...old, not: add(old.not) },
      );
    }
  }
  return out;
}

const PICKS = new Set(['topk', 'bottomk', 'limitk', 'limit_ratio']);

/** The labels that the lines are grouped by, read from the outside in. `le` is only for the percentile. */
export function groupsOf(n: PromNode | null): readonly string[] {
  if (n === null || isNumber(n)) return [];
  if (n.kind === 'aggregate' && !PICKS.has(n.fn))
    return n.grouping?.how === 'by' ? n.grouping.names.filter((l) => l !== 'le') : [];
  if (n.kind === 'binary' && !isNumber(n.left) && !isNumber(n.right))
    return groupsOf(n.group?.many === 'right' ? n.right : n.left);
  const inner = childrenOf(n).find((k) => !isNumber(k));
  return inner === undefined ? [] : groupsOf(inner);
}

const SIGNS = new Map(
  FN_IDS.map(functionOf)
    .filter((f) => f.group === 'number')
    .map((f) => [f.name, f.id]),
);

/** The function of the list that a step is; null for one that the list doesn't have. */
export function functionAt(s: Step): FnId | null {
  const { node: n } = s;
  if (n.kind === 'hand') return null;
  if (s.what === 'offset') return 'offset';
  if (s.what === 'at') return 'at';
  if (n.kind === 'binary') {
    if (!isNumber(n.left) && !isNumber(n.right)) return null;
    if (n.fn === '-' && n.left.kind === 'call' && n.left.fn === 'time') return 'time_since';
    return SIGNS.get(n.fn) ?? null;
  }
  const id = FN_IDS.find((f) => f === s.fn);
  return id !== undefined && functionOf(id).group !== 'number' ? id : null;
}

/** Whether a step was set for the person. */
export function isAuto(s: Step, auto: readonly AutoStep[]): boolean {
  const { node: n } = s;
  if (n.kind !== 'range' && n.kind !== 'aggregate' && n.kind !== 'call') return false;
  return auto.some((a) => a.from === n.nameAt.from && a.fn === n.fn);
}

export interface Need {
  readonly fn: FnId;
  readonly types: readonly MetricKind[];
}

/** The types that the functions a person chose ask of a metric; null when any will do. */
export function needOf(r: PromReading, auto: readonly AutoStep[]): Need | null {
  let need: Need | null = null;
  for (const s of r.steps) {
    const fn = functionAt(s);
    const fits = fn === null || isAuto(s, auto) ? null : functionOf(fn).fits;
    if (fn === null || fits === null) continue;
    if (fits === 'histogram') return { fn, types: ['histogram'] };
    need ??= { fn, types: fits === 'counter' ? ['counter', 'histogram'] : ['gauge', 'summary'] };
  }
  return need;
}

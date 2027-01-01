/**
 * What stands in each list of the PromQL page, and in which order (T09 §4.9). The order is read from the data: what boards
 * use first, then what tells the most apart. Nothing is known by its name (T09-021).
 */
import type { MetricKind } from '../../editor/lang/promql/edit';
import {
  fitsKind,
  FN_IDS,
  functionOf,
  type Fits,
  type FnGroup,
  type FnId,
} from '../../editor/lang/promql/functions';
import type { ListedName } from '../../api/lists';
import { metricOf, PART, type Metric, type Metrics } from './metrics';
import { findNames, type Named } from './names';

export interface MetricsList {
  readonly chosen: readonly Metric[];
  readonly family: readonly Metric[];
  /** Those that fit, the chosen ones and their family not among them. */
  readonly good: readonly Metric[];
  /** Those that don't fit the filters or the functions, as far as that is known. */
  readonly rest: readonly Metric[];
}

interface Candidate extends Metric {
  /** The histogram that it is a part of. */
  readonly of?: string;
}
const candidates = new WeakMap<ListedName, readonly Candidate[]>();
/** An entry and, when somebody looks for one, the parts of a histogram. */
function candidatesOf(x: ListedName): readonly Candidate[] {
  let c = candidates.get(x);
  if (c === undefined) {
    const m = metricOf(x);
    c = [m, ...partsOf(m).map((name) => ({ ...partOf(m, name), of: m.name }))];
    candidates.set(x, c);
  }
  return c;
}

/** Where nobody has told its names they are made from its own. */
const partsOf = (m: Metric): readonly string[] =>
  m.type === 'histogram' && m.parts.length === 0 && !PART.test(m.name)
    ? ['_bucket', '_count', '_sum'].map((end) => m.name + end)
    : m.parts;

/** Its buckets are the histogram; the others only go up, and nobody has counted their series. */
const partOf = (m: Metric, name: string): Metric => ({
  ...m,
  name,
  ...(name.endsWith('_bucket') ? {} : { type: 'counter', series: null }),
  parts: [],
});

/** The metrics with the words, the best first; without words all of them. */
export function pickMetrics(rows: readonly ListedName[], words: string): readonly Metric[] {
  if (words.trim() === '') return rows.map(metricOf);
  const found = findNames(rows.flatMap(candidatesOf), words);
  // A histogram that was found itself needs no parts.
  const whole = new Set(found.map((m) => m.name));
  return found.filter((m) => m.of === undefined || !whole.has(m.of));
}

/** A metric that no list has shown. */
export const unlisted = (name: string, metrics: Metrics): Metric => ({
  name,
  type: metrics.typeOf(name),
  help: '',
  unit: '',
  series: null,
  uses: 0,
  parts: [],
});

export function metricsList(a: {
  readonly metrics: Metrics;
  /** As the text names them. */
  readonly named: readonly string[];
  /** Those that fit, as far as they are listed, and others with names like the chosen one. */
  readonly fit: readonly Metric[];
  readonly kin: readonly Metric[];
  /** All there are, as far as they are listed; empty where nobody can say of one that it doesn't fit. */
  readonly all: readonly Metric[];
}): MetricsList {
  const { metrics, fit, kin } = a;
  const chosen = [...new Set(a.named.map((n) => metrics.listed(n)?.name ?? n))].map(
    (name): Metric => metrics.byName.get(name) ?? unlisted(name, metrics),
  );
  const isChosen = new Set(chosen.map((m) => m.name));
  const family = kin.filter((m) => !isChosen.has(m.name));
  const above = new Set([...isChosen, ...family.map((m) => m.name)]);
  const good = fit.filter((m) => !above.has(m.name));
  const fits = new Set([...above, ...fit.map((m) => m.name)]);
  return { chosen, family, good, rest: a.all.filter((m) => !fits.has(m.name)) };
}

export interface LabelNumbers {
  readonly name: string;
  /** Its values; null: not known. */
  readonly distinct: number | null;
  readonly isAtLeast?: boolean;
  /** It has a great many, whatever the number. */
  readonly isMany?: boolean;
  /** Nobody has looked it up in this time range. */
  readonly isUnsure?: boolean;
}

/** Of the product's own use: the name is a list of its own, and the limits are read by the percentile. */
export const isLabel = (l: { readonly name: string }): boolean =>
  l.name !== '__name__' && l.name !== 'le';
export const pickLabels = (rows: readonly ListedName[], words: string): readonly ListedName[] =>
  findNames(rows.filter(isLabel), words);

/** The labels of a metric: those with one value last, else the most used on boards, then the fewest values. */
export function labelsOfMetric(
  own: readonly { readonly name: string; readonly distinct: number }[],
  uses: ReadonlyMap<string, number>,
): readonly LabelNumbers[] {
  const use = (l: string) => uses.get(l) ?? 0;
  return (
    own
      // Only the percentile reads it, and it does so by itself.
      .filter((l) => l.name !== 'le' && l.name !== '__name__')
      .sort(
        (a, b) =>
          Number(a.distinct < 2) - Number(b.distinct < 2) ||
          use(b.name) - use(a.name) ||
          a.distinct - b.distinct ||
          (a.name < b.name ? -1 : 1),
      )
  );
}

/** Values of each label shown before one is in hand. */
export const GROUP_VALUES = 3;

/** What the page draws beside the query, without a word of it in the text: it stands among the functions all the same. */
export type PageFn = 'earlier' | 'limit';
const PAGE_FNS: Readonly<Record<PageFn, { readonly after: FnId; readonly group: FnGroup }>> = {
  earlier: { after: 'change', group: 'time' },
  limit: { after: 'neq', group: 'number' },
};
export const isPageFn = (id: FnId | PageFn): id is PageFn => Object.hasOwn(PAGE_FNS, id);

export interface FunctionEntry extends Named {
  readonly id: FnId | PageFn;
  readonly group: FnGroup;
  readonly words: string;
  readonly fits: Fits | null;
}

/** The functions that this page offers. */
export function functionsOf(
  words: (id: FnId) => { readonly words: string; readonly search: string },
  own: Readonly<
    Record<PageFn, { readonly name: string; readonly words: string; readonly search: string }>
  >,
): readonly FunctionEntry[] {
  return FN_IDS.map(functionOf).flatMap((f): FunctionEntry[] => {
    const w = words(f.id);
    const mine: FunctionEntry = {
      id: f.id,
      name: f.name,
      group: f.group,
      fits: f.fits,
      words: w.words,
      about: `${w.words} ${w.search}`,
    };
    const ids = (Object.keys(PAGE_FNS) as PageFn[]).filter((id) => PAGE_FNS[id].after === f.id);
    return [
      mine,
      ...ids.map((id): FunctionEntry => {
        const { name, words: said, search } = own[id];
        const { group } = PAGE_FNS[id];
        return { id, name, group, fits: null, words: said, about: `${said} ${search}` };
      }),
    ];
  });
}

export interface FunctionGroup {
  readonly group: FnGroup;
  readonly entries: readonly FunctionEntry[];
}

/** The functions by their groups. Those that fit nothing of the metric's type go to the end. */
export function functionGroups(
  all: readonly FunctionEntry[],
  words: string,
  kind: MetricKind | null,
): readonly FunctionGroup[] {
  const by = new Map<FnGroup, FunctionEntry[]>();
  for (const f of findNames(all, words)) {
    const list = by.get(f.group);
    if (list === undefined) by.set(f.group, [f]);
    else list.push(f);
  }
  const groups = [...by].map(([group, entries]) => ({ group, entries }));
  if (kind === null || words.trim() !== '') return groups;
  const useless = (g: FunctionGroup) =>
    g.entries.every((f) => !isPageFn(f.id) && !fitsKind(f.id, kind));
  return [...groups.filter((g) => !useless(g)), ...groups.filter(useless)];
}

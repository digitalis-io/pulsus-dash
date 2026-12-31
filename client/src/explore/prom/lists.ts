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
import type { Need } from './asked';
import type { Metric, Metrics } from './metrics';
import { familyOf, findNames, type Named } from './names';

export interface MetricsList {
  readonly chosen: readonly Metric[];
  readonly family: readonly Metric[];
  /** Those that fit, the chosen ones and their family not among them. */
  readonly good: readonly Metric[];
  /** Those that don't fit the filters or the functions. */
  readonly rest: readonly Metric[];
  /** All that fit, the chosen ones too. */
  readonly fit: number;
}

/** A part of a histogram, when somebody looks for it. */
const candidates = new WeakMap<Metrics, readonly Metric[]>();
function candidatesOf(m: Metrics): readonly Metric[] {
  let c = candidates.get(m);
  if (c === undefined) {
    c = m.list.flatMap((x) => [
      x,
      ...x.parts.map((name): Metric => {
        // Its buckets are the histogram; the others only go up.
        const type = name.endsWith('_bucket') ? x.type : 'counter';
        return { ...x, name, type, series: m.seriesOf(name), parts: [] };
      }),
    ]);
    candidates.set(m, c);
  }
  return c;
}

/** A metric that the start doesn't have: of a text, or of a search in a source with very many. */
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
  readonly words: string;
  /** As the text names them. */
  readonly named: readonly string[];
  /** The names under the filters; null: there are none, or they aren't known. */
  readonly under: readonly string[] | null;
  readonly need: Need | null;
}): MetricsList {
  const { metrics, words, need } = a;
  const listed = (name: string) => metrics.listed(name)?.name ?? name;
  const under = a.under === null ? null : new Set(a.under.flatMap((n) => [n, listed(n)]));
  const fits = (m: Metric) =>
    (under?.has(m.name) ?? true) &&
    (need === null || m.type === 'unknown' || need.types.includes(m.type));
  const chosen = [...new Set(a.named.map(listed))].map(
    (name): Metric => metrics.byName.get(name) ?? unlisted(name, metrics),
  );
  const isChosen = new Set(chosen.map((m) => m.name));
  const isSearch = words.trim() !== '';
  const found = isSearch ? findNames(candidatesOf(metrics), words) : metrics.list;
  const whole = new Set(found.map((m) => m.name));
  const [good, rest]: [Metric[], Metric[]] = [[], []];
  for (const m of found) {
    // A histogram that was found itself needs no parts.
    const base = isSearch ? listed(m.name) : m.name;
    if (isChosen.has(m.name) || (base !== m.name && whole.has(base))) continue;
    (fits(m) ? good : rest).push(m);
  }
  const [first] = chosen;
  const kin =
    first === undefined || isSearch
      ? []
      : familyOf(
          first.name,
          good.map((m) => m.name),
        );
  const family = kin.flatMap((n) => metrics.byName.get(n) ?? []);
  return {
    chosen,
    family,
    good: family.length === 0 ? good : good.filter((m) => !kin.includes(m.name)),
    rest,
    fit: good.length + chosen.length,
  };
}

export interface LabelNumbers {
  readonly name: string;
  /** Its values; null: not known. */
  readonly distinct: number | null;
}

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

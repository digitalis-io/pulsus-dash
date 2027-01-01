/**
 * What the page has read of the data, for the edits of the text (`Facts`, T09 §4.9). An edit asks by a selector's place; the
 * answers are kept by metric and filters, so a press finds what the lists have read already. What it misses it writes down
 * as needs, for the page to read before it asks again. Nothing is ever guessed.
 */
import type { Facets, FacetsAsk, Pairing, PairingAsk, PromMatcher } from '../../api/promBrowse';
import type { Facts, Shared } from '../../editor/lang/promql/edit';
import {
  childrenOf,
  type Binary,
  type PromNode,
  type PromReading,
  type Selector,
} from '../../editor/lang/promql/read';
import { KEEP_MS } from '../lists/useList';
import { matchersOf } from './asked';
import type { Metrics } from './metrics';

/** What an answer is good for: as long as the server keeps it. */
export { KEEP_MS } from '../lists/useList';

type Ask<T> = Omit<T, 'fromMs' | 'toMs' | 'filters'>;
export type FacetsNeed = Ask<FacetsAsk>;
export type PairingNeed = Ask<PairingAsk>;
export type FactNeed =
  /** A metric that no list has shown yet. */
  | { readonly kind: 'metric'; readonly name: string }
  | { readonly kind: 'facets'; readonly ask: FacetsNeed }
  | { readonly kind: 'pairing'; readonly ask: PairingNeed };

/** The same conditions, however they are ordered. */
export const canon = (ms: readonly PromMatcher[]): string =>
  JSON.stringify(ms.map((m) => [m.label, m.op, m.value]).sort());

interface Counts {
  readonly at: number;
  readonly of: Map<string, number>;
  /** Every value is among them. */
  readonly all: boolean;
}

export class FactStore {
  readonly #now: () => number;
  readonly #labels = new Map<string, { readonly at: number; readonly names: readonly string[] }>();
  readonly #counts = new Map<string, Counts>();
  readonly #matched = new Map<string, { readonly at: number; readonly n: number }>();
  readonly #pairs = new Map<string, { readonly at: number; readonly p: Pairing }>();

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  #fresh<T extends { readonly at: number }>(x: T | undefined): T | null {
    return x !== undefined && this.#now() - x.at < KEEP_MS ? x : null;
  }

  put(ask: FacetsNeed, f: Facets): void {
    const at = this.#now();
    this.#labels.set(ask.metric, { at, names: f.labels.map((l) => l.name) });
    // Of a part of the series no number is sure.
    if (!f.complete) return;
    this.#matched.set(`${ask.metric}|${canon(ask.matchers)}`, { at, n: f.matched });
    const v = f.values;
    if (v === undefined) return;
    const others = ask.matchers.filter((m) => m.label !== v.label);
    const key = `${ask.metric}|${canon(others)}|${v.label}`;
    const old = this.#fresh(this.#counts.get(key));
    const of = new Map(old?.of);
    for (const i of v.items) of.set(i.value, i.series);
    const whole = ask.only === undefined && ask.contains === undefined;
    const all = (whole && v.items.length === v.distinct) || old?.all === true;
    this.#counts.set(key, { at: old?.at ?? at, of, all });
  }

  putPairing(ask: PairingNeed, p: Pairing): void {
    this.#pairs.set(pairKey(ask), { at: this.#now(), p });
  }

  labelsOf(metric: string): readonly string[] | null {
    return this.#fresh(this.#labels.get(metric))?.names ?? null;
  }

  /** The series with a value, without the metric's own conditions on the label. */
  seriesWith(s: Selector, label: string, value: string): number | null {
    if (s.metric === null) return null;
    const key = `${s.metric}|${canon(othersOf(s, label))}|${label}`;
    const c = this.#fresh(this.#counts.get(key));
    return c === null ? null : (c.of.get(value) ?? (c.all ? 0 : null));
  }

  seriesUnder(s: Selector, label: string): number | null {
    if (s.metric === null) return null;
    return this.#fresh(this.#matched.get(`${s.metric}|${canon(othersOf(s, label))}`))?.n ?? null;
  }

  pairing(ask: PairingNeed): Pairing | null {
    return this.#fresh(this.#pairs.get(pairKey(ask)))?.p ?? null;
  }
}

const othersOf = (s: Selector, label: string) => matchersOf(s).filter((m) => m.label !== label);
export const pairKey = (a: PairingNeed): string =>
  JSON.stringify([a.metric, canon(a.matchers), a.with.metric, canon(a.with.matchers), a.on]);

/** The sign that two selectors meet at. */
function signOf(root: PromNode | null, a: Selector, b: Selector): Binary | null {
  const within = (n: PromNode, s: Selector) => n.from <= s.from && s.to <= n.to;
  let n = root;
  while (n !== null && n !== a && n !== b) {
    const next: PromNode | undefined = childrenOf(n).find((c) => within(c, a) && within(c, b));
    if (next === undefined) return n.kind === 'binary' ? n : null;
    n = next;
  }
  return null;
}

/** The labels that two selectors are paired by in a text; null when that isn't known. */
export function onOf(
  r: PromReading,
  left: number,
  right: number,
  labelsOf: (metric: string) => readonly string[] | null,
): readonly string[] | null {
  const [a, b] = [r.selectors[left], r.selectors[right]];
  const n = a === undefined || b === undefined ? null : signOf(r.root, a, b);
  if (n === null || n.byHand) return null;
  if (n.match?.how === 'on') return n.match.names.toSorted();
  const [x, y] = [a, b].map((s) => (s?.metric == null ? null : labelsOf(s.metric)));
  if (x == null || y == null) return null;
  // One that a side hasn't is empty there, as the language has it.
  const all = new Set([...x, ...y]);
  for (const l of n.match?.names ?? []) all.delete(l);
  return [...all].sort();
}

export function pairingNeed(a: Selector | undefined, b: Selector | undefined): PairingNeed | null {
  if (a?.metric == null || b?.metric == null) return null;
  return {
    metric: a.metric,
    matchers: matchersOf(a),
    with: { metric: b.metric, matchers: matchersOf(b) },
  };
}

/** The facts for an edit of `r`; what isn't known is added to `needs`. */
export function factsFor(
  r: PromReading,
  store: FactStore,
  metrics: Metrics,
  needs: FactNeed[],
): Facts {
  const labelsOf = (metric: string) => store.labelsOf(metric) ?? facets({ metric, matchers: [] });
  const pairs = (ask: PairingNeed) => {
    const p = store.pairing(ask);
    if (p === null) needs.push({ kind: 'pairing', ask });
    return p;
  };
  const known = (name: string): Metrics => {
    if (!metrics.knows(name)) needs.push({ kind: 'metric', name });
    return metrics;
  };
  const facets = (ask: FacetsNeed) => {
    needs.push({ kind: 'facets', ask });
    return null;
  };
  const ofValue = (s: Selector, label: string, only: readonly string[]) =>
    s.metric === null
      ? null
      : facets({ metric: s.metric, matchers: othersOf(s, label), label, only });
  return {
    typeOf: (name) => known(name).typeOf(name),
    seriesOf: (name) => known(name).seriesOf(name),
    labelsOf,
    seriesWith: (at, label, value) => {
      const s = r.selectors[at];
      if (s === undefined) return null;
      // The server takes no empty value; how many series lack a label nobody needs to know.
      if (value === '') return null;
      return store.seriesWith(s, label, value) ?? ofValue(s, label, [value]);
    },
    seriesUnder: (at, label) => {
      const s = r.selectors[at];
      if (s?.metric == null) return null;
      return (
        store.seriesUnder(s, label) ?? facets({ metric: s.metric, matchers: othersOf(s, label) })
      );
    },
    shared: (label, left, right): Shared | null => {
      const ask = pairingNeed(r.selectors[left], r.selectors[right]);
      if (ask === null) return null;
      const p = pairs(ask);
      if (p === null) return null;
      const found = p.shared.find((s) => s.label === label);
      return found ?? { both: 0, left: 0, right: 0 };
    },
    oneValue: (label, many, one) => {
      const ask = pairingNeed(r.selectors[many], r.selectors[one]);
      const on = onOf(r, many, one, labelsOf);
      if (ask === null || on === null) return null;
      return pairs({ ...ask, on })?.brings?.includes(label) ?? null;
    },
  };
}

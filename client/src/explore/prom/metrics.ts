/**
 * The metrics that the page has seen (T09 §4.9): a histogram is one, though the database has three names for it. Nobody holds
 * all of them; one in a text that no list has shown yet is asked for by its name.
 */
import type { ListedName } from '../../api/lists';
import { metricKind, type MetricKind } from '../metricKind';
import type { Named } from './names';

export const PART = /_(?:bucket|sum|count)$/;

export interface Metric extends Named {
  readonly name: string;
  readonly type: MetricKind;
  readonly help: string;
  readonly unit: string;
  /** null: not known. */
  readonly series: number | null;
  /** Of now, while the time range is over. */
  readonly isAbout?: boolean;
  /** False: nobody has looked it up in this time range. */
  readonly checked?: boolean;
  readonly uses: number;
  /** The names that the database has for a histogram; else none. */
  readonly parts: readonly string[];
}

/** The name to ask for its small chart by. A source may say nothing of a histogram's base name, but its buckets tell by theirs. */
export const chartName = (m: Metric): string =>
  m.parts.find((p) => p.endsWith('_bucket')) ??
  (m.type === 'histogram' && !PART.test(m.name) ? `${m.name}_bucket` : m.name);

const made = new WeakMap<ListedName, Metric>();
/** An entry of a list, once. */
export function metricOf(x: ListedName): Metric {
  let m = made.get(x);
  if (m === undefined) {
    const { name, help = '', unit = '', uses, parts = [], checked, series } = x;
    const n = { series: series?.n ?? null, isAbout: series !== undefined && series.is !== 'exact' };
    m = { name, about: help, type: x.type ?? 'unknown', help, unit, uses, parts, checked, ...n };
    made.set(x, m);
  }
  return m;
}

export interface Metrics {
  /** By the name listed. */
  readonly byName: ReadonlyMap<string, Metric>;
  /** Whether everything is known of a name that can be: it is listed, or the source was asked for it. */
  knows(name: string): boolean;
  /** What a name in a text is listed as: `x_bucket` as `x`. */
  listed(name: string): Metric | null;
  /** The type of any name; `x` and its parts are all `histogram`. */
  typeOf(name: string): MetricKind;
  seriesOf(name: string): number | null;
}

export function metricsOf(
  byName: ReadonlyMap<string, Metric>,
  asked: ReadonlySet<string> = new Set(),
  /** Those whose types nobody could read. */
  untyped: ReadonlySet<string> = new Set(),
): Metrics {
  const listed = (name: string) => {
    const base = byName.get(name.replace(PART, ''));
    const isPart = base?.type === 'histogram' && base.name !== name;
    const isIts = isPart && (base.parts.length === 0 || base.parts.includes(name));
    return (isIts ? base : byName.get(name)) ?? null;
  };
  const typeOf = (name: string): MetricKind => {
    const m = listed(name);
    if (m !== null) return m.type;
    const guess = metricKind(name, (n) => byName.get(n)?.type ?? null);
    if (guess !== 'unknown') return guess;
    return name.endsWith('_total') ? 'counter' : name.endsWith('_bucket') ? 'histogram' : guess;
  };
  return {
    byName,
    knows: (name) => {
      const m = listed(name);
      return (m !== null && !untyped.has(m.name)) || asked.has(name);
    },
    listed,
    typeOf,
    // Those of a histogram are its buckets'.
    seriesOf: (name) =>
      (/_(?:sum|count)$/.test(name) ? byName.get(name) : listed(name))?.series ?? null,
  };
}

/** Metrics kept of a source, the ones seen first going first. */
const MOST = 10_000;

/** Every answer adds what it has of metrics; what was seen stays, whatever is listed now. */
export class MetricBook {
  #byName: ReadonlyMap<string, Metric> = new Map();
  #asked: ReadonlySet<string> = new Set();
  #untyped: ReadonlySet<string> = new Set();
  #now = metricsOf(this.#byName);
  readonly #listeners = new Set<() => void>();

  readonly now = (): Metrics => this.#now;
  readonly subscribe = (l: () => void): (() => void) => {
    this.#listeners.add(l);
    return () => {
      this.#listeners.delete(l);
    };
  };

  /**
   * `asked`: names that the source was asked for and has answered, whether it has them or not. `isTyped`: the types were
   * read; else what was known of them stays, and nothing counts as known by this.
   */
  put(items: readonly ListedName[], asked: readonly string[] = [], isTyped = true): void {
    const news = items
      .map((x) => over(this.#byName.get(x.name), metricOf(x)))
      .filter((m) => !isSame(this.#byName.get(m.name), m));
    const names = asked.filter((n) => !this.#asked.has(n));
    const isKnown = (m: string) => this.#byName.has(m) && !this.#untyped.has(m);
    const isNew = (x: ListedName) =>
      isTyped ? this.#untyped.has(x.name) : !isKnown(x.name) && !this.#untyped.has(x.name);
    const turned = items.filter(isNew).map((x) => x.name);
    if (news.length + names.length + turned.length === 0) return;
    const untyped = new Set(this.#untyped);
    for (const n of turned) {
      if (isTyped) untyped.delete(n);
      else untyped.add(n);
    }
    this.#untyped = untyped;
    const byName = new Map(this.#byName);
    for (const m of news) {
      const old = byName.get(m.name);
      // A search may know less of a histogram than its own read.
      const parts = m.parts.length === 0 && old?.type === m.type ? old.parts : m.parts;
      byName.delete(m.name);
      byName.set(m.name, { ...m, parts, series: m.series ?? old?.series ?? null });
    }
    for (const name of byName.keys()) {
      if (byName.size <= MOST) break;
      byName.delete(name);
    }
    this.#byName = byName;
    this.#asked = new Set([...this.#asked, ...names]);
    this.#now = metricsOf(byName, this.#asked, untyped);
    for (const l of this.#listeners) l();
  }
}

/** What an answer leaves open doesn't take the place of what is known. */
const over = (old: Metric | undefined, m: Metric): Metric =>
  old === undefined
    ? m
    : {
        ...m,
        type: m.type === 'unknown' ? old.type : m.type,
        unit: m.unit === '' ? old.unit : m.unit,
        ...(m.help === '' ? { help: old.help, about: old.help } : {}),
      };

const isSame = (a: Metric | undefined, b: Metric): boolean =>
  a !== undefined &&
  a.type === b.type &&
  a.unit === b.unit &&
  a.help === b.help &&
  (b.series === null || a.series === b.series) &&
  (b.parts.length === 0 || a.parts.join(' ') === b.parts.join(' '));

const books = new WeakMap<object, Map<string, MetricBook>>();
/** That of a source, for as long as the app keeps its answers. */
export function bookOf(s: { readonly queryClient: object; readonly tenant: string }): MetricBook {
  const all = books.get(s.queryClient) ?? new Map<string, MetricBook>();
  books.set(s.queryClient, all);
  const book = all.get(s.tenant) ?? new MetricBook();
  all.set(s.tenant, book);
  return book;
}

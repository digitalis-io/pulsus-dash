/** The metrics of a source as the page lists them: a histogram is one, though the database has three names for it. */
import type { StartMetric } from '../../api/promBrowse';
import { metricKind, type MetricKind } from '../metricKind';
import type { Named } from './names';

const PART = /_(?:bucket|sum|count)$/;

export interface Metric extends Named {
  readonly name: string;
  readonly type: MetricKind;
  readonly help: string;
  readonly unit: string;
  /** null: not known. */
  readonly series: number | null;
  readonly uses: number;
  /** The names that the database has for a histogram; else none. */
  readonly parts: readonly string[];
}

/** The name to ask for its small chart by. A source may say nothing of a histogram's base name, but its buckets tell by theirs. */
export const chartName = (m: Metric): string =>
  m.parts.find((p) => p.endsWith('_bucket')) ?? m.name;

export interface Metrics {
  /** The most used first, then by name. */
  readonly list: readonly Metric[];
  /** By the name listed. */
  readonly byName: ReadonlyMap<string, Metric>;
  /** What a name in a text is listed as: `x_bucket` as `x`. */
  listed(name: string): Metric | null;
  /** The type of any name; `x` and its parts are all `histogram`. */
  typeOf(name: string): MetricKind;
  seriesOf(name: string): number | null;
}

export function metricsOf(start: readonly StartMetric[]): Metrics {
  const own = new Map(start.map((m) => [m.name, m]));
  const isHistogram = (base: string) => own.get(`${base}_bucket`)?.type === 'histogram';
  const list: Metric[] = [];
  for (const m of start) {
    const base = m.name.replace(PART, '');
    if (base !== m.name && isHistogram(base)) {
      if (!m.name.endsWith('_bucket')) continue;
      const parts = ['_bucket', '_count', '_sum'].map((p) => base + p).filter((p) => own.has(p));
      const uses = parts.reduce((n, p) => n + (own.get(p)?.uses ?? 0), 0);
      list.push({ ...m, name: base, about: m.help, uses, parts });
    } else list.push({ ...m, about: m.help, parts: [] });
  }
  list.sort((a, b) => b.uses - a.uses || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const byName = new Map(list.map((m) => [m.name, m]));
  const listed = (name: string) => {
    const base = name.replace(PART, '');
    return (isHistogram(base) ? byName.get(base) : undefined) ?? byName.get(name) ?? null;
  };
  const typeOf = (name: string): MetricKind => {
    const m = listed(name);
    if (m !== null) return m.type;
    const guess = metricKind(name, (n) => own.get(n)?.type ?? null);
    if (guess !== 'unknown') return guess;
    return name.endsWith('_total') ? 'counter' : name.endsWith('_bucket') ? 'histogram' : guess;
  };
  return {
    list,
    byName,
    listed,
    typeOf,
    seriesOf: (name) => own.get(name)?.series ?? listed(name)?.series ?? null,
  };
}

/** None: they couldn't be read. */
export const NO_METRICS: Metrics = metricsOf([]);
/** They are still being read. */
export const UNREAD_METRICS: Metrics = metricsOf([]);

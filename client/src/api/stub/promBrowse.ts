/** The stub's lists and small charts of the PromQL page (T07-036 to T07-038), worked out over one of two made-up sources. */
import type {
  Facets,
  FoundValues,
  LabelHead,
  Pairing,
  PromAsk,
  PromBrowseApi,
  PromMatcher,
  PromPreview,
} from '../promBrowse';
import { holds, pairingOf, under, type Labels } from './promJoins';
import { setOf, type StubMetric, type StubSet } from './promSets';

/** Series of a metric at most. */
const MOST = 400;
const PARTS = /_(?:bucket|sum|count)$/;
const BOUNDS = ['0.1', '0.25', '0.5', '1', '+Inf'];

/** Every third combination is left out, so that values differ in their numbers. */
function seriesOf(set: StubSet, m: StubMetric, buckets: boolean): Labels[] {
  let out: Labels[] = [{}];
  const { told } = m;
  const names = (buckets ? [...m.labels, 'le'] : m.labels).filter((l) => l !== told);
  for (const name of names) {
    const values = name === 'le' ? BOUNDS : (set.values[name] ?? []);
    out = out.flatMap((l) => values.map((v) => ({ ...l, [name]: v }))).slice(0, MOST);
  }
  if (told !== undefined) {
    const values = set.values[told] ?? [];
    out = out.map((l, i) => ({ ...l, [told]: values[i % values.length] ?? '' }));
  }
  return out.length < 12 ? out : out.filter((_, i) => (i * 7) % 5 !== 3);
}

/** What the database would have: a histogram is three names, the other metrics one. */
function seriesNamed(set: StubSet, name: string): Labels[] | null {
  const own = set.metrics.find((m) => m.name === name && m.type !== 'histogram');
  if (own !== undefined) return seriesOf(set, own, false);
  const base = set.metrics.find(
    (m) => m.type === 'histogram' && m.name === name.replace(PARTS, ''),
  );
  return base === undefined || !PARTS.test(name)
    ? null
    : seriesOf(set, base, name.endsWith('_bucket'));
}

const namesOf = (set: StubSet): string[] =>
  set.metrics.flatMap((m) =>
    m.type === 'histogram' ? ['_bucket', '_count', '_sum'].map((p) => m.name + p) : [m.name],
  );

/** The names that a list is about: all, or the one asked for as a label. */
const namesUnder = (set: StubSet, a: PromAsk): string[] => {
  const own = a.matchers.filter((m) => m.label === '__name__');
  return namesOf(set).filter((name) => own.every((m) => holds({ __name__: name }, m)));
};

const matchersOf = (a: PromAsk): PromMatcher[] => [
  ...a.matchers.filter((m) => m.label !== '__name__'),
  ...(a.filters ?? []).map((f) => ({ label: f.key, op: '=' as const, value: f.value })),
];

/** Each value of a label with how many of `series` have it, most first. */
function countsOf(series: readonly Labels[], label: string): (readonly [string, number])[] {
  const n = new Map<string, number>();
  for (const l of series) {
    const v = l[label];
    if (v !== undefined) n.set(v, (n.get(v) ?? 0) + 1);
  }
  return [...n].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

const without = (ms: readonly PromMatcher[], label: string) => ms.filter((m) => m.label !== label);
const has = (v: string, part: string | undefined) =>
  part === undefined || v.toLowerCase().includes(part.toLowerCase());

/** The metrics that have each value of a label, under the matchers of the others. */
function metricsWith(set: StubSet, a: PromAsk, label: string): (readonly [string, number])[] {
  const n = new Map<string, number>();
  for (const name of namesUnder(set, a)) {
    const series = under(seriesNamed(set, name) ?? [], without(matchersOf(a), label));
    for (const [v] of countsOf(series, label)) n.set(v, (n.get(v) ?? 0) + 1);
  }
  return [...n].sort((x, y) => (x[0] < y[0] ? -1 : 1));
}

function facets(set: StubSet, a: Parameters<PromBrowseApi['facets']>[1]): Facets {
  const all = seriesNamed(set, a.metric) ?? [];
  const ms = matchersOf(a);
  const labels = [...new Set(all.flatMap(Object.keys))].sort();
  const counts = (label: string) => countsOf(under(all, without(ms, label)), label);
  const { label, only } = a;
  const values = label === undefined ? [] : counts(label);
  const found = values.filter(([v]) => has(v, a.contains));
  const listed =
    only === undefined
      ? found.slice(0, a.limit ?? 200)
      : only.map((o) => [o, values.find(([v]) => v === o)?.[1] ?? 0] as const);
  return {
    series: all.length,
    matched: under(all, ms).length,
    complete: true,
    labels: labels.map((name) => ({ name, distinct: counts(name).length })),
    ...(label === undefined
      ? {}
      : {
          values: {
            label,
            distinct: values.length,
            found: only === undefined ? found.length : listed.filter(([, n]) => n > 0).length,
            items: listed.map(([value, series]) => ({ value, series })),
          },
        }),
  };
}

/** A side of a pair: all its series, and the filters on them. */
const sideOf = (set: StubSet, metric: string, under: readonly PromMatcher[]) => ({
  all: seriesNamed(set, metric) ?? [],
  under,
});

function pairing(set: StubSet, a: Parameters<PromBrowseApi['pairing']>[1]): Pairing {
  const { with: other } = a;
  const left = sideOf(set, a.metric, matchersOf(a));
  const right = sideOf(set, other.metric, matchersOf({ ...a, matchers: other.matchers }));
  return pairingOf(other.metric, left, right, a.on);
}

function lenders(set: StubSet, a: Parameters<PromBrowseApi['lenders']>[1]): Pairing[] {
  const left = sideOf(set, a.metric, matchersOf(a));
  const own = new Set(left.all.flatMap(Object.keys));
  return namesOf(set)
    .filter((name) => name.endsWith('_info') && name !== a.metric)
    .map((name) => pairingOf(name, left, sideOf(set, name, matchersOf({ ...a, matchers: [] }))))
    .filter(
      (p) => p.paired > 0 && [...(p.brings ?? []), ...(p.clash ?? [])].some((l) => !own.has(l)),
    )
    .sort((x, y) => y.paired - x.paired);
}

/** Labels that one step of a search over all of them looks in. */
const STEP = 6;

function search(set: StubSet, a: Parameters<PromBrowseApi['values']>[1]): FoundValues {
  const labels = a.label === undefined ? Object.keys(set.values) : [a.label];
  const from = a.after ?? 0;
  const to = Math.min(labels.length, from + STEP);
  const found = labels.slice(from, to).flatMap((label) =>
    metricsWith(set, a, label)
      .filter(([v]) => has(v, a.contains))
      .slice(0, a.label === undefined ? 10 : (a.limit ?? 100))
      .map(([value]) => ({ label, value })),
  );
  return { found, more: false, searched: to, of: labels.length };
}

/** A small chart of 60 points: always the same for a name, whatever the time. */
function preview(set: StubSet, a: PromAsk, name: string): PromPreview {
  const base = name.replace(/_bucket$/, '');
  const m = set.metrics.find((x) => x.name === base);
  const read = m?.type === 'histogram' ? `${base}_count` : name;
  const n = under(seriesNamed(set, read) ?? [], matchersOf(a)).length;
  if (n === 0 || m?.type === 'unknown') return { name, points: null, reason: 'no_data' };
  const seed = Array.from(base).reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 9973, 7);
  let random = seed;
  const points = Array.from({ length: 60 }, (_, i) => {
    random = (random * 16807) % 2147483647;
    const noise = random / 2147483647 - 0.5;
    const slow = Math.sin(i / (6 + (seed % 7)) + seed) + 0.4 * Math.sin(i / 3.1 + seed / 3);
    const step = i > 40 && i < 52 ? 4 : 0;
    const shapes = [slow, slow + 0.7 * noise, slow + 0.1 * noise, step + 0.2 * noise, noise, 0];
    return n * (5 + (shapes[seed % shapes.length] ?? 0));
  });
  return { name, points };
}

/** As the server: a late answer to nobody. */
async function settled<T>(signal: AbortSignal | undefined, value: () => T): Promise<T> {
  await Promise.resolve();
  signal?.throwIfAborted();
  return value();
}

/** So long an answer about the series of a metric takes: another time for each metric, as a server's do. */
const LATE_MS = [4, 28, 12, 20];
const lateOf = (metric: string): number =>
  LATE_MS[Array.from(metric).reduce((n, c) => n + c.charCodeAt(0), 0) % LATE_MS.length] ?? 0;

export const stubPromBrowse: PromBrowseApi = {
  startMetrics: (tenant, signal) =>
    settled(signal, () => {
      const set = setOf(tenant);
      const metrics = set.metrics.flatMap((m) => {
        const names = m.type === 'histogram' ? ['_bucket', '_count', '_sum'] : [''];
        return names.map((part) => ({
          name: m.name + part,
          // As the database's own: a part of a histogram is that, but its count and sum only go up.
          type: part === '_count' || part === '_sum' ? ('counter' as const) : m.type,
          help: m.help,
          unit: m.unit,
          series: seriesNamed(set, m.name + part)?.length ?? null,
          uses: part === '_count' || part === '_sum' ? 0 : m.uses,
        }));
      });
      metrics.sort((a, b) => b.uses - a.uses || (a.name < b.name ? -1 : 1));
      return { metrics, missing: [], cut: false };
    }),
  startLabels: (tenant, signal) =>
    settled(signal, () => {
      const set = setOf(tenant);
      const labels = [...Object.keys(set.values), 'le'].map((name) => ({
        name,
        uses: set.uses[name] ?? 0,
        metrics: set.metrics.filter((m) => m.labels.includes(name)).length,
      }));
      labels.sort((a, b) => b.uses - a.uses || b.metrics - a.metrics || (a.name < b.name ? -1 : 1));
      return { labels, missing: [], cut: false };
    }),
  lists: (tenant, ask, signal) =>
    settled(signal, () => {
      const set = setOf(tenant);
      const ms = matchersOf(ask);
      const hits = namesUnder(set, ask).filter(
        (n) => under(seriesNamed(set, n) ?? [], ms).length > 0,
      );
      const names =
        ask.want === 'names'
          ? hits
          : hits.flatMap((n) => under(seriesNamed(set, n) ?? [], ms).flatMap(Object.keys));
      const listed = [...new Set(names)].filter((n) => has(n, ask.contains)).sort();
      return { names: listed, cut: false };
    }),
  heads: (tenant, ask, signal) =>
    settled(signal, () =>
      ask.labels.map((name): LabelHead => {
        const all = metricsWith(setOf(tenant), ask, name);
        const { only } = ask;
        const items =
          only === undefined
            ? all.slice(0, ask.values ?? 3)
            : only.map((o) => [o, all.find(([v]) => v === o)?.[1] ?? 0] as const);
        return {
          name,
          distinct: all.length,
          capped: false,
          items: items.map(([value, metrics]) => ({ value, metrics })),
        };
      }),
    ),
  values: (tenant, ask, signal) => settled(signal, () => search(setOf(tenant), ask)),
  facets: async (tenant, ask, signal) => {
    await new Promise((r) => setTimeout(r, lateOf(ask.metric)));
    return settled(signal, () => facets(setOf(tenant), ask));
  },
  pairing: (tenant, ask, signal) => settled(signal, () => pairing(setOf(tenant), ask)),
  lenders: (tenant, ask, signal) => settled(signal, () => lenders(setOf(tenant), ask)),
  previews: (tenant, ask, signal) =>
    settled(signal, () => ask.names.map((name) => preview(setOf(tenant), ask, name))),
};

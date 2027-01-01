/** The stub's lists and small charts of the PromQL page (T07-036 to T07-038), worked out over one of two made-up sources. */
import type { ListedName, ListPage, NamesRequest, ValuesRequest } from '../lists';
import type {
  Facets,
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

/** A page of what there is: as the server, those with the text at their beginning first. */
function pageOf<T extends object>(
  all: readonly T[],
  a: NamesRequest | ValuesRequest,
  nameOf: (x: T) => string,
): ListPage<T & { uses: number; checked: boolean }> {
  const { find = '', only, limit = 100 } = a;
  const begins = (x: T) => Number(nameOf(x).toLowerCase().startsWith(find.toLowerCase()));
  const fit = all
    .filter((x) => only?.includes(nameOf(x)) ?? true)
    .toSorted((x, y) => begins(y) - begins(x));
  const from = Number(a.after ?? 0);
  return {
    items: fit.slice(from, from + limit).map((x) => ({ uses: 0, checked: true, ...x })),
    listed: 'all',
    total: { n: fit.length, is: 'exact' },
    minFind: 1,
    missing: [],
    ...(from + limit < fit.length ? { next: String(from + limit) } : {}),
  };
}

const exact = (n: number) => ({ n, is: 'exact' as const });
const nameOf = (x: { readonly name: string }) => x.name;
/** The most used first, then the largest, then by name. */
const inOrder = (a: ListedName & { n: number }, b: ListedName & { n: number }) =>
  b.uses - a.uses || b.n - a.n || (a.name < b.name ? -1 : 1);

function metrics(set: StubSet, a: NamesRequest): ListPage<ListedName> {
  const ms = matchersOf(a);
  const there = namesUnder(set, a).filter((n) => under(seriesNamed(set, n) ?? [], ms).length > 0);
  const all = set.metrics.flatMap((m) => {
    const names =
      m.type === 'histogram' ? ['_bucket', '_count', '_sum'].map((p) => m.name + p) : [];
    const own = names.length === 0 ? m.name : `${m.name}_bucket`;
    const isIn = [m.name, ...names].some((n) => there.includes(n));
    const isFit =
      [m.name, ...names, m.help].some((t) => has(t, a.find)) && (a.types?.includes(m.type) ?? true);
    const n = seriesNamed(set, own)?.length ?? 0;
    const { name, type, help, unit, uses } = m;
    const parts = names.length === 0 ? {} : { parts: names };
    const item = { name, type, help, unit, uses, checked: true, many: false, n, ...parts };
    return isIn && isFit ? [{ ...item, series: exact(n) }] : [];
  });
  // A histogram is known by any of its names.
  const only = a.only?.flatMap((n) => [n, n.replace(PARTS, '')]);
  return pageOf(all.sort(inOrder), { ...a, ...(only === undefined ? {} : { only }) }, nameOf);
}

function labels(set: StubSet, a: NamesRequest): ListPage<ListedName> {
  const ms = matchersOf(a);
  const series = namesUnder(set, a).map((n) => under(seriesNamed(set, n) ?? [], ms));
  const all = [...Object.keys(set.values), 'le'].flatMap((name) => {
    const n = series.filter((of) => of.some((l) => name in l)).length;
    const item = { name, uses: set.uses[name] ?? 0, checked: true, many: false, n };
    return n === 0 || !has(name, a.find) ? [] : [item];
  });
  const page = pageOf(all.sort(inOrder), a, nameOf);
  if (a.only === undefined) return page;
  const count = (l: ListedName) => exact(metricsWith(set, a, l.name).length);
  return { ...page, items: page.items.map((l) => ({ ...l, values: count(l) })) };
}

/** Labels that one step of a search over all of them looks in. */
const STEP = 6;

function values(
  set: StubSet,
  a: ValuesRequest,
): ListPage<{ value: string; label?: string } & Counted> {
  const { of, after, find, only } = a;
  if (of !== undefined) {
    const all = metricsWith(set, a, of)
      .filter(([v]) => has(v, find))
      .map(([value, n]) => ({ value, ...(only === undefined ? {} : { count: exact(n) }) }));
    return pageOf(all, a, (x) => x.value);
  }
  const names = Object.keys(set.values).sort();
  const from = Number(after ?? 0);
  const all = names.slice(from, from + STEP).flatMap((label) =>
    metricsWith(set, a, label)
      .filter(([v]) => has(v, find))
      .slice(0, 10)
      .map(([value]) => ({ label, value })),
  );
  const next = from + STEP < names.length ? { next: String(from + STEP) } : {};
  const { after: _, ...first } = a;
  return { ...pageOf(all, first, (x) => x.value), ...next };
}
interface Counted {
  readonly uses: number;
  readonly checked: boolean;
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
  names: (tenant, ask, signal) =>
    settled(signal, () => (ask.what === 'metrics' ? metrics : labels)(setOf(tenant), ask)),
  values: (tenant, ask, signal) => settled(signal, () => values(setOf(tenant), ask)),
  facets: async (tenant, ask, signal) => {
    await new Promise((r) => setTimeout(r, lateOf(ask.metric)));
    return settled(signal, () => facets(setOf(tenant), ask));
  },
  pairing: (tenant, ask, signal) => settled(signal, () => pairing(setOf(tenant), ask)),
  lenders: (tenant, ask, signal) => settled(signal, () => lenders(setOf(tenant), ask)),
  previews: (tenant, ask, signal) =>
    settled(signal, () => ask.names.map((name) => preview(setOf(tenant), ask, name))),
};

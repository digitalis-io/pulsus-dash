/** The list routes of the PromQL page (T07-036, T07-037) for `HttpApi`, loaded with the page. */
import type { Client } from 'openapi-fetch';
import { kindOfType } from '../../explore/metricKind';
import type { components, paths } from '../gen/schema';
import type {
  Facets,
  FacetsAsk,
  FoundValues,
  LabelHead,
  LendersAsk,
  Pairing,
  PairingAsk,
  PromAsk,
  PromBrowseApi,
  PromMatcher,
  PromNames,
  PromPreview,
  StartLabel,
  StartLabels,
  StartMetric,
  StartMetrics,
  StartPart,
} from '../promBrowse';
import { answer, bad, isCount, isObj, type Obj } from './answer';

type S = components['schemas'];
/** What has a default needn't be sent, though the schema's types ask for it. */
type With<T, Default extends keyof T> = Omit<T, Default> & Partial<Pick<T, Default>>;
/** The posts of this module, each with its body. */
interface Bodies {
  readonly lists: S['PromListsRequest'];
  readonly 'label-heads': With<S['PromLabelHeadsRequest'], 'values'>;
  readonly values: With<S['PromValueSearchRequest'], 'after' | 'limit'>;
  readonly facets: With<S['PromFacetsRequest'], 'limit'>;
  readonly previews: S['PromPreviewsRequest'];
  readonly joins: With<S['PromJoinsRequest'], 'limit'>;
}

const isText = (v: unknown): v is string => typeof v === 'string';

/** The items of a list, each as `good` says. */
function items<T extends object>(
  b: Obj,
  key: string,
  good: (x: Obj & Partial<T>) => boolean,
): readonly T[] {
  const v = b[key];
  if (!Array.isArray(v) || !v.every((x) => isObj(x) && good(x as Obj & Partial<T>)))
    throw bad(`/${key}`);
  return v as T[];
}

function texts(b: Obj, key: string): readonly string[] {
  const v = b[key];
  if (!Array.isArray(v) || !v.every(isText)) throw bad(`/${key}`);
  return v;
}

const isCut = (b: Obj): boolean =>
  isObj(b['completeness']) && b['completeness']['truncated'] === true;

function matchersOf(m: readonly PromMatcher[]): { matchers?: PromMatcher[] } {
  return m.length === 0
    ? {}
    : { matchers: m.map(({ label, op, value }) => ({ label, op, value })) };
}

const askOf = (a: PromAsk) => ({
  ...matchersOf(a.matchers),
  ...(a.filters === undefined || a.filters.length === 0
    ? {}
    : { filters: a.filters.map(({ key, value }) => ({ name: key, value })) }),
  from: a.fromMs,
  to: a.toMs,
});

/** `o` without what is undefined. */
const given = <T extends object>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };

export class HttpPromBrowse implements PromBrowseApi {
  constructor(private readonly client: Client<paths>) {}

  private start(tenant: string, want: 'metrics' | 'labels', signal?: AbortSignal): Promise<Obj> {
    return answer(() =>
      this.client.GET('/api/dash/v1/prom/start', {
        params: { query: { tenant, want } },
        ...(signal === undefined ? {} : { signal }),
      }),
    );
  }

  private post<R extends keyof Bodies>(
    route: R,
    tenant: string,
    body: Bodies[R],
    signal?: AbortSignal,
  ): Promise<Obj> {
    // The paths differ in their last part alone, and `Bodies` says what each takes.
    const path = `/api/dash/v1/prom/${route}` as '/api/dash/v1/prom/lists';
    return answer(() =>
      this.client.POST(path, {
        params: { query: { tenant } },
        body: body as Bodies['lists'],
        ...(signal === undefined ? {} : { signal }),
      }),
    );
  }

  async startMetrics(tenant: string, signal?: AbortSignal): Promise<StartMetrics> {
    const b = await this.start(tenant, 'metrics', signal);
    const metrics = items<StartMetric>(b, 'metrics', (m) => isText(m['name']) && isText(m['type']));
    return {
      metrics: metrics.map((m) => ({ ...m, type: kindOfType(m.type) ?? 'unknown' })),
      missing: texts(b, 'missing') as readonly StartPart[],
      cut: isCut(b),
    };
  }

  async startLabels(tenant: string, signal?: AbortSignal): Promise<StartLabels> {
    const b = await this.start(tenant, 'labels', signal);
    return {
      labels: items<StartLabel>(b, 'labels', (l) => isText(l['name'])),
      missing: texts(b, 'missing') as readonly StartPart[],
      cut: isCut(b),
    };
  }

  async lists(
    tenant: string,
    ask: Parameters<PromBrowseApi['lists']>[1],
    signal?: AbortSignal,
  ): Promise<PromNames> {
    const body = { ...askOf(ask), want: ask.want, ...given({ contains: ask.contains }) };
    const b = await this.post('lists', tenant, body, signal);
    return { names: texts(b, 'names'), cut: isCut(b) };
  }

  async heads(
    tenant: string,
    ask: Parameters<PromBrowseApi['heads']>[1],
    signal?: AbortSignal,
  ): Promise<readonly LabelHead[]> {
    const more = given({ values: ask.values, only: ask.only && [...ask.only] });
    const body = { ...askOf(ask), labels: [...ask.labels], ...more };
    const b = await this.post('label-heads', tenant, body, signal);
    return items<LabelHead>(
      b,
      'labels',
      (l) => isText(l['name']) && isCount(l['distinct']) && Array.isArray(l['items']),
    );
  }

  async values(
    tenant: string,
    ask: Parameters<PromBrowseApi['values']>[1],
    signal?: AbortSignal,
  ): Promise<FoundValues> {
    const more = given({ label: ask.label, after: ask.after, limit: ask.limit });
    const body = { ...askOf(ask), contains: ask.contains, ...more };
    const b = await this.post('values', tenant, body, signal);
    if (!isCount(b['searched']) || !isCount(b['of'])) throw bad('/searched');
    return {
      found: items(b, 'found', (f) => isText(f['label']) && isText(f['value'])),
      more: b['more'] === true,
      searched: b['searched'],
      of: b['of'],
    };
  }

  async facets(tenant: string, ask: FacetsAsk, signal?: AbortSignal): Promise<Facets> {
    const { metric, label, contains, only, limit } = ask;
    const body = {
      ...askOf(ask),
      metric,
      ...given({ label, contains, only: only && [...only], limit }),
    };
    const b = await this.post('facets', tenant, body, signal);
    if (!isCount(b['series']) || !isCount(b['matched'])) throw bad('/series');
    const { values } = b;
    if (label !== undefined && !isObj(values)) throw bad('/values');
    if (isObj(values)) {
      items(values, 'items', (v) => isText(v['value']) && isCount(v['series']));
      if (!isCount(values['distinct']) || !isCount(values['found'])) throw bad('/values');
    }
    return {
      series: b['series'],
      matched: b['matched'],
      complete: b['complete'] === true,
      labels: items(b, 'labels', (l) => isText(l['name']) && isCount(l['distinct'])),
      ...(isObj(values) ? { values: values as unknown as NonNullable<Facets['values']> } : {}),
    };
  }

  async previews(
    tenant: string,
    ask: Parameters<PromBrowseApi['previews']>[1],
    signal?: AbortSignal,
  ): Promise<readonly PromPreview[]> {
    const b = await this.post('previews', tenant, { ...askOf(ask), names: [...ask.names] }, signal);
    const { from, step, as_of: now } = b;
    if (!isCount(from) || !isCount(step) || step === 0 || !isCount(now)) throw bad('/step');
    const isPoint = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v));
    const previews = items<PromPreview>(
      b,
      'previews',
      (p) =>
        isText(p['name']) &&
        (p.points === null ? isText(p.reason) : Array.isArray(p.points) && p.points.every(isPoint)),
    );
    // The times go up to the next full five minutes: what is still to come isn't a gap.
    const past = Math.max(1, Math.floor((now - from) / step) + 1);
    return previews.map((p) =>
      p.points === null ? p : { name: p.name, points: p.points.slice(0, past) },
    );
  }

  async pairing(tenant: string, ask: PairingAsk, signal?: AbortSignal): Promise<Pairing> {
    const other = { metric: ask.with.metric, ...matchersOf(ask.with.matchers) };
    const more = given({ on: ask.on && [...ask.on] });
    const body = { ...askOf(ask), metric: ask.metric, with: other, ...more };
    // For a metric that is named there is always one.
    const [join] = joinsOf(await this.post('joins', tenant, body, signal));
    if (join === undefined) throw bad('/joins');
    return join;
  }

  async lenders(
    tenant: string,
    ask: LendersAsk,
    signal?: AbortSignal,
  ): Promise<readonly Pairing[]> {
    const body = { ...askOf(ask), metric: ask.metric, limit: MOST_JOINS };
    return joinsOf(await this.post('joins', tenant, body, signal));
  }
}

/** All that the server gives. */
const MOST_JOINS = 50;

const joinsOf = (b: Obj): readonly Pairing[] =>
  items<Obj>(
    b,
    'joins',
    (j) => isText(j['metric']) && isCount(j['left']) && isCount(j['paired']) && isText(j['many']),
  ).map((j) => ({
    metric: j['metric'] as string,
    on: texts(j, 'on'),
    dropped: texts(j, 'dropped'),
    shared: items(j, 'shared', (s) => isText(s['label']) && isCount(s['both'])),
    differ: texts(j, 'differ'),
    brings: j['brings'] === null ? null : texts(j, 'brings'),
    clash:
      j['clash'] === null
        ? null
        : items<{ label: string }>(j, 'clash', (c) => isText(c['label'])).map((c) => c.label),
    left: j['left'] as number,
    paired: j['paired'] as number,
    many: j['many'] as Pairing['many'],
  }));

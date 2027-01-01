/** What the PromQL page asks for beside its lists (T07-037, T07-038) for `HttpApi`, loaded with the page. */
import type { components } from '../gen/schema';
import type {
  Facets,
  FacetsAsk,
  LendersAsk,
  Pairing,
  PairingAsk,
  PromBrowseApi,
  PromPreview,
} from '../promBrowse';
import { answer, bad, isCount, isObj, type Obj } from './answer';
import { askOf, given, HttpLists, isText, items, matchersOf, texts } from './lists';

type S = components['schemas'];
/** What has a default needn't be sent, though the schema's types ask for it. */
type With<T, Default extends keyof T> = Omit<T, Default> & Partial<Pick<T, Default>>;
/** The posts of this module, each with its body. */
interface Bodies {
  readonly facets: With<S['PromFacetsRequest'], 'limit'>;
  readonly previews: S['PromPreviewsRequest'];
  readonly joins: With<S['PromJoinsRequest'], 'limit'>;
}

export class HttpPromBrowse extends HttpLists implements PromBrowseApi {
  private post<R extends keyof Bodies>(
    route: R,
    tenant: string,
    body: Bodies[R],
    signal?: AbortSignal,
  ): Promise<Obj> {
    // The paths differ in their last part alone, and `Bodies` says what each takes.
    const path = `/api/dash/v1/prom/${route}` as '/api/dash/v1/prom/facets';
    return answer(() =>
      this.client.POST(path, {
        params: { query: { tenant } },
        body: body as S['PromFacetsRequest'],
        ...(signal === undefined ? {} : { signal }),
      }),
    );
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

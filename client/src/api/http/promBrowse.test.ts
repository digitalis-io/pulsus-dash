// unit:prom-browse-api: the requests and answers of the PromQL page's lists (T07-036, T07-037), and the stub's two sources.
import createClient from 'openapi-fetch';
import { describe, expect, it } from 'vitest';
import type { paths } from '../gen/schema';
import { HttpApi } from '../HttpApi';
import { stubPromBrowse } from '../stub/promBrowse';
import { setOf } from '../stub/promSets';

const ASK = {
  matchers: [{ label: 'x', op: '=', value: 'a' }],
  filters: [{ key: 'y', value: '1' }],
  fromMs: 1,
  toMs: 2,
} as const;
const SENT = {
  matchers: [{ label: 'x', op: '=', value: 'a' }],
  filters: [{ name: 'y', value: '1' }],
  from: 1,
  to: 2,
};
const WHOLE = { as_of: 1, completeness: { truncated: false } };

function api(status: number, body: object) {
  const requests: Request[] = [];
  const client = createClient<paths>({
    baseUrl: 'http://localhost',
    fetch: (req: Request) => {
      requests.push(req);
      const headers = { 'Content-Type': 'application/json', 'Retry-After': '3' };
      return Promise.resolve(new Response(JSON.stringify(body), { status, headers }));
    },
  });
  const sent = async (): Promise<unknown[]> => {
    const [r] = requests;
    const url = new URL(r?.url ?? '');
    return [url.pathname + url.search, r?.method === 'POST' ? ((await r.json()) as unknown) : null];
  };
  return { sent, lists: new HttpApi(client).promBrowse() };
}

describe('unit:prom-browse-api', () => {
  it('reads the start', async () => {
    const m = { name: 'a_total', type: 'odd', help: '', unit: '', series: null, uses: 2 };
    const a = api(200, { ...WHOLE, metrics: [m], missing: ['types'] });
    const r = await (await a.lists).startMetrics('demo');
    expect(r).toEqual({ metrics: [{ ...m, type: 'unknown' }], missing: ['types'], cut: false });
    expect(await a.sent()).toEqual(['/api/dash/v1/prom/start?tenant=demo&want=metrics', null]);
    const l = api(200, { ...WHOLE, labels: [{ name: 'x', uses: 1, metrics: 3 }], missing: [] });
    expect((await (await l.lists).startLabels('demo')).labels).toHaveLength(1);
  });

  it('asks for lists, heads and values', async () => {
    const lists = api(200, { as_of: 1, completeness: { truncated: true }, names: ['a', 'b'] });
    expect(await (await lists.lists).lists('demo', { ...ASK, want: 'names' })).toEqual({
      names: ['a', 'b'],
      cut: true,
    });
    expect(await lists.sent()).toEqual([
      '/api/dash/v1/prom/lists?tenant=demo',
      { ...SENT, want: 'names' },
    ]);
    const head = { name: 'x', distinct: 2, capped: false, items: [{ value: 'a', metrics: null }] };
    const heads = api(200, { ...WHOLE, labels: [head] });
    const bare = { matchers: [], fromMs: 1, toMs: 2, labels: ['x'] };
    expect(await (await heads.lists).heads('demo', bare)).toEqual([head]);
    expect((await heads.sent())[1]).toEqual({ from: 1, to: 2, labels: ['x'] });
    const found = { found: [{ label: 'x', value: 'ab' }], more: true, searched: 12, of: 40 };
    const values = api(200, { ...WHOLE, ...found });
    expect(await (await values.lists).values('demo', { ...ASK, contains: 'b', after: 0 })).toEqual(
      found,
    );
    expect((await values.sent())[1]).toEqual({ ...SENT, contains: 'b', after: 0 });
  });

  it('asks for small charts, and leaves out what is still to come', async () => {
    const previews = [
      { name: 'a', points: [1, null, 3, null] },
      { name: 'b', points: null, reason: 'too_many' },
    ];
    const a = api(200, { ...WHOLE, as_of: 25, step: 10, from: 0, to: 30, previews });
    const names = ['a', 'b'];
    expect(await (await a.lists).previews('demo', { ...ASK, names })).toEqual([
      { name: 'a', points: [1, null, 3] },
      previews[1],
    ]);
    expect(await a.sent()).toEqual(['/api/dash/v1/prom/previews?tenant=demo', { ...SENT, names }]);
    const odd = api(200, { ...WHOLE, step: 10, from: 0, to: 30, previews: [{ name: 'a' }] });
    await expect((await odd.lists).previews('demo', { ...ASK, names })).rejects.toMatchObject({
      kind: 'badResponse',
    });
  });

  it('asks for facets and for how two metrics pair', async () => {
    const values = { label: 'x', distinct: 2, found: 2, items: [{ value: 'a', series: 3 }] };
    const all = { series: 9, matched: 3, complete: true, labels: [{ name: 'x', distinct: 2 }] };
    const facets = api(200, { ...WHOLE, metric: 'm', ...all, values });
    const ask = { ...ASK, metric: 'm', label: 'x', only: ['a'] };
    expect(await (await facets.lists).facets('demo', ask)).toEqual({ ...all, values });
    expect((await facets.sent())[1]).toEqual({ ...SENT, metric: 'm', label: 'x', only: ['a'] });
    const shared = [{ label: 'x', both: 1, left: 2, right: 3 }];
    const some = { metric: 'n', on: ['x'], dropped: ['c'], shared, differ: ['y'], brings: ['v'] };
    const numbers = { left: 6, paired: 5, many: 'left' };
    const clash = [{ label: 'w', reason: 'twice_without_partner' }];
    const joins = api(200, { ...WHOLE, joins: [{ ...some, ...numbers, clash }] });
    const pair = { ...ASK, metric: 'm', with: { metric: 'n', matchers: [] }, on: ['x'] };
    const want = { ...some, ...numbers, clash: ['w'] };
    expect(await (await joins.lists).pairing('demo', pair)).toEqual(want);
    expect(await joins.sent()).toEqual([
      '/api/dash/v1/prom/joins?tenant=demo',
      { ...SENT, metric: 'm', with: { metric: 'n' }, on: ['x'] },
    ]);
    // Without a second metric: those that can lend a label.
    const lenders = api(200, { ...WHOLE, joins: [{ ...some, ...numbers, clash }] });
    expect(await (await lenders.lists).lenders('demo', { ...ASK, metric: 'm' })).toEqual([want]);
    expect((await lenders.sent())[1]).toEqual({ ...SENT, metric: 'm', limit: 50 });
    // Of a part of the series it isn't known what could be brought.
    const part = { ...some, ...numbers, brings: null, clash: null };
    const cut = api(200, { ...WHOLE, joins: [part] });
    expect(await (await cut.lists).pairing('demo', pair)).toMatchObject({
      brings: null,
      clash: null,
    });
  });

  it('gives refusals their kind, and a broken answer none', async () => {
    const refused = async (status: number, body: object) =>
      (await api(status, body).lists)
        .lists('demo', { ...ASK, want: 'names' })
        .then(() => null)
        .catch((e: unknown) => e);
    const error = { code: 'too_broad', message: 'no' };
    expect(await refused(422, { error })).toMatchObject({ kind: 'tooBroad' });
    expect(await refused(429, { error })).toMatchObject({
      kind: 'busy',
      detail: { hint: { retryAfter: '3' } },
    });
    expect(await refused(200, { ...WHOLE, names: [1] })).toMatchObject({ kind: 'badResponse' });
  });

  it('the stub has two sources without a label or a metric in common', async () => {
    const [a, b] = [setOf('demo'), setOf('sandbox')];
    const both = Object.keys(a.values).filter((l) => l in b.values);
    expect(both).toEqual([]);
    expect(a.metrics.filter((m) => b.metrics.some((n) => n.name === m.name))).toEqual([]);
    for (const tenant of ['demo', 'sandbox']) {
      const { metrics } = await stubPromBrowse.startMetrics(tenant);
      const [first] = metrics;
      const one = { matchers: [], fromMs: 0, toMs: 1, metric: first?.name ?? '' };
      const f = await stubPromBrowse.facets(tenant, one);
      expect(f.series).toBe(first?.series);
      const label = f.labels.find((l) => l.distinct > 1)?.name ?? '';
      const v = (await stubPromBrowse.facets(tenant, { ...one, label })).values;
      const [top] = v?.items ?? [];
      const matchers = [{ label, op: '=' as const, value: top?.value ?? '' }];
      const under = await stubPromBrowse.facets(tenant, { ...one, matchers });
      expect([under.matched, under.series]).toEqual([top?.series, f.series]);
    }
  });
});

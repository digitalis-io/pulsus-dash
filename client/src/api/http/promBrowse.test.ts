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
  it('asks for a page of names, and for the next one as the first', async () => {
    const m = {
      name: 'a',
      type: 'odd',
      uses: 2,
      checked: true,
      many: false,
      series: { n: 4, is: 'exact' },
    };
    const more = { listed: 'some', reason: 'slow', next: 'x1', min_find: 3, retry_at: 9 };
    const a = api(200, {
      ...WHOLE,
      items: [m],
      missing: ['types'],
      ...more,
      total: { n: 7, is: 'at_least' },
    });
    const about = {
      what: 'metrics',
      types: ['counter'],
      after: 'x0',
      find: 'b',
      page: 'p',
    } as const;
    expect(await (await a.lists).names('demo', { ...ASK, ...about })).toEqual({
      items: [{ ...m, type: 'unknown' }],
      ...{ listed: 'some', reason: 'slow', next: 'x1', minFind: 3, retryAt: 9 },
      ...{ missing: ['types'], total: { n: 7, is: 'at_least' } },
    });
    expect(await a.sent()).toEqual([
      '/api/dash/v1/lists/names?tenant=demo',
      { lang: 'promql', ...SENT, ...about },
    ]);
  });

  it('a further page of another list says so, and a refusal names its field', async () => {
    const whole = { ...WHOLE, listed: 'all', min_find: 1, missing: [], items: [] };
    const a = api(200, { ...whole, changed: true });
    expect(await (await a.lists).names('demo', { ...ASK, what: 'labels' })).toMatchObject({
      changed: true,
    });
    const fields = [{ pointer: '/find', message_key: 'lists.find_short', message: 'x' }];
    const b = api(400, { error: { code: 'invalid', message: 'x', fields } });
    await expect((await b.lists).names('demo', { ...ASK, what: 'labels' })).rejects.toMatchObject({
      fields: [{ pointer: '/find', messageKey: 'lists.find_short' }],
    });
  });

  it('asks for values, of a label or of all', async () => {
    const v = { value: 'ab', uses: 0, checked: false };
    const all = { ...WHOLE, listed: 'all', min_find: 1, missing: [] };
    const bare = { matchers: [], fromMs: 1, toMs: 2 };
    const of = api(200, { ...all, items: [v] });
    expect(
      (await (await of.lists).values('demo', { ...bare, of: 'x', wait: false })).items,
    ).toEqual([v]);
    expect(await of.sent()).toEqual([
      '/api/dash/v1/lists/values?tenant=demo',
      { lang: 'promql', from: 1, to: 2, of: { name: 'x' }, wait: false },
    ]);
    // Of a search through all labels each says which it is of.
    const lost = api(200, { ...all, items: [v] });
    await expect((await lost.lists).values('demo', { ...bare, find: 'a' })).rejects.toMatchObject({
      kind: 'badResponse',
    });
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
        .names('demo', { ...ASK, what: 'labels' })
        .then(() => null)
        .catch((e: unknown) => e);
    const error = { code: 'too_broad', message: 'no' };
    expect(await refused(422, { error })).toMatchObject({ kind: 'tooBroad' });
    expect(await refused(429, { error })).toMatchObject({
      kind: 'busy',
      detail: { hint: { retryAfter: '3' } },
    });
    expect(await refused(200, { ...WHOLE, listed: 'all', missing: [], items: [1] })).toMatchObject({
      kind: 'badResponse',
    });
  });

  it('the stub has two sources without a label or a metric in common', async () => {
    const [a, b] = [setOf('demo'), setOf('sandbox')];
    const both = Object.keys(a.values).filter((l) => l in b.values);
    expect(both).toEqual([]);
    expect(a.metrics.filter((m) => b.metrics.some((n) => n.name === m.name))).toEqual([]);
    for (const tenant of ['demo', 'sandbox']) {
      const any = { matchers: [], fromMs: 0, toMs: 1, what: 'metrics' } as const;
      const [first] = (await stubPromBrowse.names(tenant, any)).items;
      const one = { matchers: [], fromMs: 0, toMs: 1, metric: first?.name ?? '' };
      const f = await stubPromBrowse.facets(tenant, one);
      expect(f.series).toBe(first?.series?.n);
      const label = f.labels.find((l) => l.distinct > 1)?.name ?? '';
      const v = (await stubPromBrowse.facets(tenant, { ...one, label })).values;
      const [top] = v?.items ?? [];
      const matchers = [{ label, op: '=' as const, value: top?.value ?? '' }];
      const under = await stubPromBrowse.facets(tenant, { ...one, matchers });
      expect([under.matched, under.series]).toEqual([top?.series, f.series]);
    }
  });
});

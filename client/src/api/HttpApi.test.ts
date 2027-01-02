import createClient from 'openapi-fetch';
import { afterEach, describe, expect, it, vi } from 'vitest';
import counterRaw from '../../../wire/fixtures/json/promql-range-counter.json?raw';
import gaugeRaw from '../../../wire/fixtures/json/promql-instant-gauge.json?raw';
import logStreamsRaw from '../../../wire/fixtures/json/logql-streams-backward-1.json?raw';
import logMetricRaw from '../../../wire/fixtures/json/logql-metric.json?raw';
import logVolumeRaw from '../../../wire/fixtures/json/logql-volume.json?raw';
import type { Api } from './Api';
import type { paths } from './gen/schema';
import { HttpApi } from './HttpApi';
import {
  decodeStats,
  DSF_ACCEPT,
  MAX_CHUNK,
  PAUSE_THRESHOLD_BYTES,
  setRangeDecoder,
  streamDecoder,
  type DecodedRange,
  type DecodeSession,
} from './rangeDecoder';
import { rangeFromDecoded } from '../data/dsfRange';
import { decodedMessage, routeJson } from '../test/dsfFixtures';
import {
  ApiError,
  BoardConflictError,
  isApiError,
  type LogsRequest,
  type RangeRequest,
} from './types';

/** The bootstrap body of plan #59 §3.5 for the e2e database (one binding, `demo`). */
const BOOTSTRAP = {
  principal: { id: 'local', name: 'Local user', email: '', role: 'admin' },
  org: { slug: 'default', name: 'Default organisation' },
  tenants: [{ slug: 'demo', name: 'demo', datasource: { state: 'not_checked' } }],
  default_tenant: 'demo',
  server: { version: '0.1.0-dev', commit: 'abc' },
  can_sign_out: false,
};

function json(status: number, body: unknown): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** An HttpApi whose fetch is `fake`; it records the requests. */
function api(fake: (req: Request) => Promise<Response>): { api: Api; requests: Request[] } {
  const requests: Request[] = [];
  const client = createClient<paths>({
    baseUrl: 'http://localhost',
    fetch: (req: Request) => {
      requests.push(req);
      return fake(req);
    },
  });
  return { api: new HttpApi(client), requests };
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('the promise resolved');
}

describe('HttpApi (A1)', () => {
  it('maps the bootstrap body to the session', async () => {
    const { api: a, requests } = api(() => Promise.resolve(json(200, BOOTSTRAP)));
    expect(await a.getSession()).toEqual({
      user: { id: 'local', name: 'Local user', email: '', role: 'admin' },
      org: { name: 'Default organisation' },
      tenants: [{ slug: 'demo', name: 'demo', dataSource: { state: 'notChecked' } }],
      defaultTenant: 'demo',
      server: { version: '0.1.0-dev', commit: 'abc' },
      canSignOut: false,
    });
    expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      'GET /api/dash/v1/bootstrap',
    ]);
  });

  it('maps transport and HTTP errors', async () => {
    const net = api(() => Promise.reject(new TypeError('Failed to fetch')));
    expect(isApiError(await rejection(net.api.getSession()), 'network')).toBe(true);

    const internal = api(() =>
      Promise.resolve(json(500, { error: { code: 'internal', message: 'internal error' } })),
    );
    const e = await rejection(internal.api.getSession());
    expect(isApiError(e, 'unknown')).toBe(true);
    expect((e as ApiError).message).toBe('internal error');

    const missing = api(() =>
      Promise.resolve(json(404, { error: { code: 'not_found', message: 'not found' } })),
    );
    expect(isApiError(await rejection(missing.api.getSession()), 'notFound')).toBe(true);
  });

  it('re-throws an abort unchanged', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const { api: a } = api((req) =>
      req.signal.aborted
        ? Promise.reject(new DOMException('The operation was aborted.', 'AbortError'))
        : Promise.resolve(json(200, BOOTSTRAP)),
    );
    const e = await rejection(a.getSession(ctrl.signal));
    expect(e).toBeInstanceOf(DOMException);
    expect((e as DOMException).name).toBe('AbortError');
  });
});

/** A.10 of plan #62: the query and check methods of HttpApi. */
const R: RangeRequest = { query: 'up', fromMs: 1, toMs: 2, widthPx: 3 };

function envelope(status: number, error: Record<string, unknown>): () => Promise<Response> {
  return () => Promise.resolve(json(status, { error }));
}

describe('HttpApi queries (A.10)', () => {
  it('1-2: sends the range request and decodes the body', async () => {
    const { api: a, requests } = api(() => Promise.resolve(json(200, counterRaw)));
    const r = await a.queryRange('demo', R);
    expect(r.stepMs).toBe(15000);
    expect(r.series).toHaveLength(2);
    const req = requests[0];
    expect(req?.method).toBe('POST');
    expect(req === undefined ? '' : new URL(req.url).pathname + new URL(req.url).search).toBe(
      '/api/dash/v1/query/promql/range?tenant=demo',
    );
    expect(await req?.text()).toBe('{"query":"up","from":1,"to":2,"width_px":3}');

    // `onHeaders` (#562) fires once the response arrives and never reaches the body.
    let heard = 0;
    const h = api(() => Promise.resolve(json(200, counterRaw)));
    await h.api.queryRange('demo', {
      ...R,
      onHeaders: () => {
        heard++;
      },
    });
    expect(heard).toBe(1);
    expect(await h.requests[0]?.text()).toBe('{"query":"up","from":1,"to":2,"width_px":3}');

    const t = api(() => Promise.resolve(json(200, counterRaw)));
    await t.api.queryRange('demo', { ...R, timeoutMs: 500 });
    expect(await t.requests[0]?.text()).toBe(
      '{"query":"up","from":1,"to":2,"width_px":3,"timeout_ms":500}',
    );
  });

  it('asks for the highest series, and repeats what was said of them (T07-043)', async () => {
    const { api: a, requests } = api(() => Promise.resolve(json(200, counterRaw)));
    const top = { k: 60, by: 'mean' } as const;
    await a.queryRange('demo', { ...R, top });
    await a.queryRange('demo', { ...R, top: { ...top, many: { series: 9, asOfMs: 5 } } });
    await a.queryRange('demo', { ...R, top: { ...top, many: { series: 9, eachMoment: true } } });
    const sent = await Promise.all(requests.map(async (r) => JSON.parse(await r.text()) as object));
    const want = { ...top, buckets: false };
    expect(sent.map((b) => ('top' in b ? b.top : null))).toEqual([
      want,
      { ...want, many: { series: 9, as_of: 5 } },
      { ...want, many: { series: 9, each_moment: true } },
    ]);
  });

  it('a refused query (429) carries how long the server asks to wait', async () => {
    const { api: a } = api(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { code: 'budget_exhausted', message: 'busy' } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '3' },
        }),
      ),
    );
    for (const ask of [
      () => a.queryRange('demo', R),
      () => a.queryInstant('demo', { query: 'up', atMs: 5 }),
      () => a.queryLogs('demo', L),
      () => a.queryVolume('demo', L),
      () => a.queryPatterns('demo', { query: 'q', fromMs: 1, toMs: 2, baseline: '7d' }),
      () => a.variableValues('demo', { lang: 'promql', query: 'q', fromMs: 1, toMs: 2 }),
    ]) {
      await expect(ask()).rejects.toMatchObject({
        kind: 'busy',
        detail: { hint: { retryAfter: '3' } },
      });
    }
  });

  const cases: [number, () => Promise<Response>, string, string | null, object][] = [
    [
      3,
      envelope(400, {
        code: 'invalid',
        message: '1:4: parse error: x',
        fields: [{ pointer: '/query', message_key: 'query.invalid' }],
        hint: { position: { offset: 3 } },
        query_id: 'q1',
      }),
      'queryInvalid',
      '1:4: parse error: x',
      { position: 3, queryId: 'q1' },
    ],
    [
      4,
      envelope(400, {
        code: 'invalid',
        message: '1:4: parse error: x',
        fields: [{ pointer: '/query', message_key: 'query.invalid' }],
      }),
      'queryInvalid',
      '1:4: parse error: x',
      {},
    ],
    [
      5,
      envelope(400, {
        code: 'virtual_unsupported',
        message: 'm',
        fields: [{ pointer: '/query', message_key: 'query.reserved' }],
        hint: { reserved: 'ALERTS' },
      }),
      'queryInvalid',
      null,
      { hint: { reserved: 'ALERTS' } },
    ],
    [
      6,
      envelope(400, {
        code: 'invalid',
        message: 'bad',
        fields: [{ pointer: '/to', message_key: 'field.range' }],
      }),
      'unknown',
      'bad',
      {},
    ],
    [
      7,
      envelope(413, { code: 'invalid', message: 'body too large' }),
      'unknown',
      'body too large',
      {},
    ],
    [8, envelope(404, { code: 'not_found', message: 'unknown tenant' }), 'notFound', null, {}],
    [
      9,
      envelope(422, { code: 'too_broad', message: 'm', hint: { action: 'narrow' } }),
      'tooBroad',
      null,
      { hint: { action: 'narrow' } },
    ],
    [10, envelope(429, { code: 'budget_exhausted', message: 'm' }), 'busy', null, {}],
    [
      11,
      envelope(502, {
        code: 'unavailable',
        message: 'm',
        hint: { reason: 'upstream_unreachable' },
      }),
      'unavailable',
      null,
      { hint: { reason: 'upstream_unreachable' } },
    ],
    [12, envelope(503, { code: 'unavailable', message: 'm' }), 'unavailable', null, {}],
    [13, envelope(504, { code: 'unavailable', message: 'm' }), 'timeout', null, {}],
  ];
  for (const [n, response, kind, message, detail] of cases) {
    it(`${String(n)}: maps the envelope to ${kind}`, async () => {
      const { api: a } = api(response);
      const e = await rejection(a.queryRange('demo', R));
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).kind).toBe(kind);
      if (message !== null) expect((e as ApiError).message).toBe(message);
      expect((e as ApiError).detail).toEqual(detail);
    });
  }

  it('14: rejects a body the decoder refuses', async () => {
    const body = JSON.parse(counterRaw) as { frames: { key: string }[] };
    const f = body.frames[0];
    if (f !== undefined) f.key = 'ABC';
    const { api: a } = api(() => Promise.resolve(json(200, body)));
    const e = await rejection(a.queryRange('demo', R));
    expect((e as ApiError).kind).toBe('badResponse');
    expect((e as ApiError).message).toContain('/frames/0/key');
  });

  it('15-16: maps transport failures and re-throws aborts', async () => {
    const net = api(() => Promise.reject(new TypeError('Failed to fetch')));
    expect(((await rejection(net.api.queryRange('demo', R))) as ApiError).kind).toBe('network');
    const ctrl = new AbortController();
    ctrl.abort();
    const abort = new DOMException('The operation was aborted.', 'AbortError');
    const ab = api(() => Promise.reject(abort));
    expect(await rejection(ab.api.queryRange('demo', R, ctrl.signal))).toBe(abort);
  });

  it('17: sends the instant request', async () => {
    const { api: a, requests } = api(() => Promise.resolve(json(200, gaugeRaw)));
    const r = await a.queryInstant('demo', { query: 'q', atMs: 5 });
    expect(r.kind).toBe('series');
    expect(r.kind === 'series' ? r.series : []).toHaveLength(2);
    const req = requests[0];
    expect(req === undefined ? '' : new URL(req.url).pathname + new URL(req.url).search).toBe(
      '/api/dash/v1/query/promql/instant?tenant=demo',
    );
    expect(await req?.text()).toBe('{"query":"q","at":5}');
  });

  it('18-19: checks the data source', async () => {
    const { api: a, requests } = api(() =>
      Promise.resolve(json(200, { state: 'unreachable', checked_at: 7 })),
    );
    expect(await a.checkDataSource('demo')).toEqual({ state: 'unreachable', checkedAtMs: 7 });
    const req = requests[0];
    expect(
      req === undefined
        ? ''
        : `${req.method} ${new URL(req.url).pathname}${new URL(req.url).search}`,
    ).toBe('GET /api/dash/v1/datasource/check?tenant=demo');
    const nc = api(() => Promise.resolve(json(200, { state: 'not_checked' })));
    expect(await nc.api.checkDataSource('demo')).toEqual({ state: 'notChecked' });
  });
});

describe('HttpApi prom routes', () => {
  const C = { truncated: false, warnings: [], infos: [] };
  const target = (r: Request | undefined) =>
    r === undefined ? '' : `${r.method} ${new URL(r.url).pathname}${new URL(r.url).search}`;

  it('sends the four GETs with repeated match', async () => {
    const values = { values: ['a'], completeness: C };
    const { api: a, requests } = api((req) => {
      const p = new URL(req.url).pathname;
      if (p.endsWith('/series')) return Promise.resolve(json(200, { series: [], completeness: C }));
      if (p.endsWith('/metadata'))
        return Promise.resolve(json(200, { metrics: {}, completeness: C }));
      return Promise.resolve(json(200, values));
    });
    expect(
      (await a.promLabels('demo', { fromMs: 1, toMs: 2, match: ['a', 'b'], limit: 1000 })).values,
    ).toEqual(['a']);
    expect(
      (await a.promLabelValues('demo', '__name__', { fromMs: 1, toMs: 2, match: [] })).values,
    ).toEqual(['a']);
    expect((await a.promSeries('demo', { fromMs: 1, toMs: 2, match: ['up'] })).series).toEqual([]);
    expect((await a.promMetadata('demo', { limit: 10000 })).metrics).toEqual({});
    expect(requests.map(target)).toEqual([
      'GET /api/dash/v1/prom/labels?tenant=demo&from=1&to=2&match=a&match=b&limit=1000',
      'GET /api/dash/v1/prom/label/__name__/values?tenant=demo&from=1&to=2',
      'GET /api/dash/v1/prom/series?tenant=demo&from=1&to=2&match=up',
      'GET /api/dash/v1/prom/metadata?tenant=demo&limit=10000',
    ]);
  });

  it('maps errors and re-throws aborts', async () => {
    const broad = api(envelope(422, { code: 'too_broad', message: 'm' }));
    await expect(broad.api.promLabels('demo', { fromMs: 1, toMs: 2 })).rejects.toSatisfy(
      (e: unknown) => isApiError(e, 'tooBroad'),
    );
    const ctrl = new AbortController();
    ctrl.abort();
    const abort = new DOMException('The operation was aborted.', 'AbortError');
    const ab = api(() => Promise.reject(abort));
    await expect(
      ab.api.promLabelValues('demo', 'job', { fromMs: 1, toMs: 2 }, ctrl.signal),
    ).rejects.toBe(abort);
  });
});

describe('HttpApi log completion', () => {
  // Plan #66 Part A §3.2.
  const C = { truncated: false, warnings: [], infos: [] };
  const target = (r: Request | undefined) =>
    r === undefined ? '' : `${r.method} ${new URL(r.url).pathname}${new URL(r.url).search}`;

  it('sends the two GETs; query only when non-empty, limit only when given', async () => {
    const { api: a, requests } = api(() =>
      Promise.resolve(json(200, { values: ['x'], completeness: C })),
    );
    const c = new AbortController();
    const r = await a.logLabels('demo', { fromMs: 1, toMs: 2 }, c.signal);
    expect(r.values).toEqual(['x']);
    expect(r.completeness.truncated).toBe(false);
    await a.logLabels('demo', { fromMs: 1, toMs: 2, query: '{app="a"}', limit: 5 });
    await a.logLabels('demo', { fromMs: 1, toMs: 2, query: '' });
    await a.logLabelValues('demo', 'a b', { fromMs: 1, toMs: 2, query: '{app="a"}' });
    expect(requests.map(target)).toEqual([
      'GET /api/dash/v1/logs/labels?tenant=demo&from=1&to=2',
      'GET /api/dash/v1/logs/labels?tenant=demo&from=1&to=2&query=%7Bapp%3D%22a%22%7D&limit=5',
      'GET /api/dash/v1/logs/labels?tenant=demo&from=1&to=2',
      'GET /api/dash/v1/logs/label/a%20b/values?tenant=demo&from=1&to=2&query=%7Bapp%3D%22a%22%7D',
    ]);
    expect(requests[0]?.signal.aborted).toBe(false);
    c.abort();
    expect(requests[0]?.signal.aborted).toBe(true);
  });

  it('maps a refused reserved scope and a bad selector to queryInvalid', async () => {
    const reserved = api(
      envelope(400, {
        code: 'virtual_unsupported',
        message: 'm',
        fields: [{ pointer: '/query', message_key: 'query.reserved' }],
      }),
    );
    expect(
      isApiError(
        await rejection(reserved.api.logLabels('demo', { fromMs: 1, toMs: 2 })),
        'queryInvalid',
      ),
    ).toBe(true);
    const bad = api(
      envelope(400, {
        code: 'invalid',
        message: 'm',
        fields: [{ pointer: '/query', message_key: 'query.invalid' }],
      }),
    );
    expect(
      isApiError(
        await rejection(bad.api.logLabelValues('demo', 'app', { fromMs: 1, toMs: 2 })),
        'queryInvalid',
      ),
    ).toBe(true);
  });
});

const AUTHOR = { kind: 'local', name: 'Local user' };
const SPEC = { title: 'Board', panels: [], sections: [] };

function boardBody(etag: string) {
  return {
    uid: 'k3v9x0q2m7a1zp',
    title: 'Board',
    version: Number(etag),
    updated_at: '2026-11-19T12:00:00Z',
    updated_by: AUTHOR,
    etag,
    schema_version: 2,
    spec: SPEC,
  };
}

describe('http boards', () => {
  it('http boards', async () => {
    const list = api(() =>
      Promise.resolve(
        json(200, {
          items: [
            {
              uid: 'u1',
              title: 'One',
              version: 3,
              updated_at: '2026-11-19T12:00:00Z',
              updated_by: AUTHOR,
            },
          ],
          truncated: true,
        }),
      ),
    );
    // An old server's answer (no tags, applied or tagsStale; plan #216 Part 1 §4.2).
    expect(await list.api.listBoards('demo')).toEqual({
      items: [
        {
          uid: 'u1',
          title: 'One',
          version: 3,
          updatedAt: '2026-11-19T12:00:00Z',
          updatedBy: 'Local user',
          tags: null,
        },
      ],
      truncated: true,
      applied: null,
      tagsStale: 0,
    });
    expect(list.requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      'GET /api/dash/v1/boards',
    ]);

    const save = api(() => Promise.resolve(json(200, { board: boardBody('4'), changed: true })));
    const saved = await save.api.saveBoard('demo', 'k3v9x0q2m7a1zp', '3', SPEC);
    expect(saved.changed).toBe(true);
    expect(saved.board.etag).toBe('4');
    const put = save.requests[0];
    expect(put?.method).toBe('PUT');
    expect(put?.headers.get('If-Match')).toBe('"3"');
    expect(await put?.clone().text()).toBe(JSON.stringify({ spec: SPEC }));

    const conflict = api(() =>
      Promise.resolve(
        json(409, {
          error: { code: 'conflict', message: 'board changed since it was read' },
          current: boardBody('4'),
        }),
      ),
    );
    const c = await rejection(conflict.api.saveBoard('demo', 'k3v9x0q2m7a1zp', '3', SPEC));
    expect(c).toBeInstanceOf(BoardConflictError);
    expect((c as BoardConflictError).current.etag).toBe('4');

    const invalid = api(() =>
      Promise.resolve(
        json(400, {
          error: {
            code: 'invalid',
            message: 'invalid board',
            fields: [{ pointer: '/title', message_key: 'board.title.required' }],
          },
        }),
      ),
    );
    const i = await rejection(invalid.api.createBoard('demo', SPEC));
    expect(isApiError(i, 'invalid')).toBe(true);
    expect((i as ApiError).fields[0]?.messageKey).toBe('board.title.required');

    const missing = api(() =>
      Promise.resolve(json(404, { error: { code: 'not_found', message: 'board not found' } })),
    );
    expect(isApiError(await rejection(missing.api.getBoard('demo', 'x')), 'notFound')).toBe(true);
    expect(isApiError(await rejection(missing.api.deleteBoard('demo', 'x', '1')), 'notFound')).toBe(
      true,
    );

    const net = api(() => Promise.reject(new TypeError('Failed to fetch')));
    expect(isApiError(await rejection(net.api.listBoards('demo')), 'network')).toBe(true);

    const ctrl = new AbortController();
    ctrl.abort();
    const aborted = api(() =>
      Promise.reject(new DOMException('The operation was aborted.', 'AbortError')),
    );
    const e = await rejection(aborted.api.getBoard('demo', 'x', ctrl.signal));
    expect((e as DOMException).name).toBe('AbortError');
  });
});

describe('http starred and recent', () => {
  /** An HttpApi whose fetch serves the bootstrap, then `fake` for every other request. */
  async function signedIn(fake: (req: Request) => Promise<Response>) {
    const r = api((req) =>
      new URL(req.url).pathname === '/api/dash/v1/bootstrap'
        ? Promise.resolve(json(200, BOOTSTRAP))
        : fake(req),
    );
    await r.api.getSession();
    r.requests.length = 0;
    return r;
  }
  const line = (r: Request | undefined) =>
    r === undefined ? '' : `${r.method} ${new URL(r.url).pathname}${new URL(r.url).search}`;
  const noContent = () => Promise.resolve(new Response(null, { status: 204 }));

  it('http starred and recent', async () => {
    const list = await signedIn(() =>
      Promise.resolve(json(200, { items: [{ uid: 'a', title: 'A' }] })),
    );
    const old = { items: [{ uid: 'a', title: 'A' }], truncated: false, applied: null };
    expect(await list.api.listStarred('demo')).toEqual(old);
    expect(line(list.requests[0])).toBe('GET /api/dash/v1/me/starred-boards');
    expect(await list.api.listRecent('demo')).toEqual(old);
    expect(line(list.requests[1])).toBe('GET /api/dash/v1/me/recent-boards?limit=5');

    const set = await signedIn(noContent);
    await expect(set.api.setStarred('demo', 'a', true)).resolves.toBeUndefined();
    await expect(set.api.setStarred('demo', 'a', false)).resolves.toBeUndefined();
    expect(set.requests.map(line)).toEqual([
      'PUT /api/dash/v1/me/starred-boards/a',
      'DELETE /api/dash/v1/me/starred-boards/a',
    ]);

    const missing = await signedIn(() =>
      Promise.resolve(json(404, { error: { code: 'not_found', message: 'board not found' } })),
    );
    expect(isApiError(await rejection(missing.api.setStarred('demo', 'a', true)), 'notFound')).toBe(
      true,
    );

    const view = await signedIn(noContent);
    const ctrl = new AbortController();
    await expect(
      view.api.recordView('demo', 'a', 1700000000000, ctrl.signal),
    ).resolves.toBeUndefined();
    expect(line(view.requests[0])).toBe('PUT /api/dash/v1/me/recent-boards/a?at=1700000000000');

    const aborted = await signedIn((req) =>
      req.signal.aborted
        ? Promise.reject(new DOMException('The operation was aborted.', 'AbortError'))
        : noContent(),
    );
    const gone = new AbortController();
    gone.abort();
    const e = await rejection(aborted.api.recordView('demo', 'a', 1, gone.signal));
    expect((e as DOMException).name).toBe('AbortError');
    expect(aborted.requests).toHaveLength(1);

    const down = await signedIn(() =>
      Promise.resolve(json(503, { error: { code: 'unavailable', message: 'store down' } })),
    );
    expect(isApiError(await rejection(down.api.recordView('demo', 'a', 1)), 'unavailable')).toBe(
      true,
    );
    const net = await signedIn(() => Promise.reject(new TypeError('Failed to fetch')));
    expect(isApiError(await rejection(net.api.listRecent('demo')), 'network')).toBe(true);

    const none = await signedIn(() => Promise.reject(new Error('no request expected')));
    expect(isApiError(await rejection(none.api.listStarred('x')), 'notFound')).toBe(true);
    expect(isApiError(await rejection(none.api.recordView('x', 'a', 1)), 'notFound')).toBe(true);
    expect(none.requests).toEqual([]);
  });
});

describe('signing out (#60)', () => {
  it('asks the server, and is done when nobody or somebody else is signed in by now', async () => {
    const { api: a } = api(() => Promise.reject(new Error('not through the client')));
    const fake = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
    vi.stubGlobal('fetch', fake);
    const no = (reason: string): Response =>
      json(401, { error: { code: 'unauthenticated', message: '', hint: { reason } } });
    for (const [answer, whose] of [
      [no('user_changed'), 'others'],
      [no('signed_out'), 'out'],
      [new Response(null, { status: 204 }), 'out'],
    ] as const) {
      fake.mockResolvedValueOnce(answer);
      await expect(a.signOut()).resolves.toBe(whose);
    }
    expect(fake).toHaveBeenLastCalledWith('/auth/logout', { method: 'POST', headers: {} });
    fake.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await a.signOut(true);
    expect(fake.mock.lastCall?.[1].body).toBe('{"everywhere":true}');
    fake.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(isApiError(await rejection(a.signOut()), 'unavailable')).toBe(true);
    vi.unstubAllGlobals();
  });

  it('the bootstrap’s permissions, only when it has some', async () => {
    const answer = (more: object) =>
      api(() => Promise.resolve(json(200, { ...BOOTSTRAP, ...more }))).api.getSession();
    expect(await answer({})).not.toHaveProperty('permissions');
    expect(await answer({ permissions: ['board.read'] })).toHaveProperty('permissions', [
      'board.read',
    ]);
  });
});

/** Plan #65 Part B §4.4: the LogQL query methods. */
const L: LogsRequest = { query: '{app="x"}', fromMs: 1, toMs: 2, widthPx: 3 };

/** H2's planned object (plan #116 A.3): every mocked LogQL body carries one. */
const LOG_PLANNED = { query: '{app="x"}', expanded: '{app="x"}', bytes: 9, step_ms: 5000 };
const LOG_PLANNED_TS = { query: '{app="x"}', expanded: '{app="x"}', bytes: 9, stepMs: 5000 };

const LOG_PAGE = {
  kind: 'streams',
  planned: LOG_PLANNED,
  start: 1,
  end: 2,
  step: 1000,
  direction: 'backward',
  streams: [
    {
      key: '0123456789abcdef',
      labels: { pod: 'a' },
      entries: [{ ts_ns: '1500000', line: 'x', level: 'info' }],
    },
  ],
  cursor: 'c'.repeat(48),
  completeness: { truncated: false, warnings: [], infos: [] },
};

describe('HttpApi log queries (plan #65 Part B)', () => {
  it('sends the range request with only the given options and decodes the page', async () => {
    const { api: a, requests } = api(() => Promise.resolve(json(200, LOG_PAGE)));
    const r = await a.queryLogs('demo', L);
    expect(r.kind).toBe('streams');
    if (r.kind === 'streams') {
      expect(Array.from(r.frame.tsNs)).toEqual([1500000n]);
      expect(r.cursor).toBe('c'.repeat(48));
    }
    const req = requests[0];
    expect(req?.method).toBe('POST');
    expect(req === undefined ? '' : new URL(req.url).pathname + new URL(req.url).search).toBe(
      '/api/dash/v1/query/logql/range?tenant=demo',
    );
    expect(await req?.text()).toBe('{"query":"{app=\\"x\\"}","from":1,"to":2,"width_px":3}');

    const all = api(() => Promise.resolve(json(200, LOG_PAGE)));
    await all.api.queryLogs('demo', {
      ...L,
      limit: 5,
      direction: 'forward',
      cursor: 'k'.repeat(48),
      timeoutMs: 500,
    });
    expect(JSON.parse((await all.requests[0]?.text()) ?? '{}')).toEqual({
      query: '{app="x"}',
      from: 1,
      to: 2,
      width_px: 3,
      limit: 5,
      direction: 'forward',
      cursor: 'k'.repeat(48),
      timeout_ms: 500,
    });
  });

  it('sends the volume request', async () => {
    const empty = {
      planned: LOG_PLANNED,
      start: 0,
      end: 1000,
      step: 1000,
      frames: [],
      completeness: LOG_PAGE.completeness,
    };
    const { api: a, requests } = api(() => Promise.resolve(json(200, empty)));
    const r = await a.queryVolume('demo', { ...L, timeoutMs: 700 });
    expect(r.series).toHaveLength(0);
    const req = requests[0];
    expect(req === undefined ? '' : new URL(req.url).pathname).toBe(
      '/api/dash/v1/query/logql/volume',
    );
    expect(await req?.text()).toBe(
      '{"query":"{app=\\"x\\"}","from":1,"to":2,"width_px":3,"timeout_ms":700}',
    );
  });

  it('passes the signal and re-throws an abort', async () => {
    const seen: (AbortSignal | null)[] = [];
    const ctrl = new AbortController();
    const { api: a } = api((req) => {
      seen.push(req.signal);
      return Promise.resolve(json(200, LOG_PAGE));
    });
    await a.queryLogs('demo', L, ctrl.signal);
    expect(seen[0]?.aborted).toBe(false);
    ctrl.abort();
    expect(seen[0]?.aborted).toBe(true);
    const abort = new DOMException('The operation was aborted.', 'AbortError');
    const ab = api(() => Promise.reject(abort));
    expect(await rejection(ab.api.queryLogs('demo', L, ctrl.signal))).toBe(abort);
    expect(await rejection(ab.api.queryVolume('demo', L, ctrl.signal))).toBe(abort);
  });

  const logCases: [string, () => Promise<Response>, string, object][] = [
    [
      'a position',
      envelope(400, {
        code: 'invalid',
        message: "unexpected end of query at byte 8: expected '}'",
        fields: [{ pointer: '/query', message_key: 'query.invalid' }],
        hint: { position: { offset: 8 } },
      }),
      'queryInvalid',
      { position: 8 },
    ],
    [
      'a cursor error',
      envelope(400, {
        code: 'invalid',
        message: 'm',
        fields: [{ pointer: '/cursor', message_key: 'cursor.mismatch' }],
      }),
      'unknown',
      {},
    ],
    ['too broad', envelope(422, { code: 'too_broad', message: 'm' }), 'tooBroad', {}],
    ['a timeout', envelope(504, { code: 'unavailable', message: 'm' }), 'timeout', {}],
  ];
  for (const [what, response, kind, detail] of logCases) {
    it(`maps ${what} to ${kind}`, async () => {
      for (const call of [
        (x: Api) => x.queryLogs('demo', L),
        (x: Api) => x.queryVolume('demo', L),
      ]) {
        const e = await rejection(call(api(response).api));
        expect(e).toBeInstanceOf(ApiError);
        expect((e as ApiError).kind).toBe(kind);
        expect((e as ApiError).detail).toEqual(detail);
      }
    });
  }

  it('refuses a 200 body the decoder refuses', async () => {
    const { api: a } = api(() => Promise.resolve(json(200, { ...LOG_PAGE, direction: 'up' })));
    const e = await rejection(a.queryLogs('demo', L));
    expect((e as ApiError).kind).toBe('badResponse');
    expect((e as ApiError).message).toContain('/direction');
    const v = api(() =>
      Promise.resolve(json(200, { planned: LOG_PLANNED, start: 1, end: 2, step: 1, frames: 3 })),
    );
    expect(((await rejection(v.api.queryVolume('demo', L))) as ApiError).kind).toBe('badResponse');
  });
});

describe('HttpApi LogQL planning (plan #116 §3.8, A.3)', () => {
  it('H1: the log bodies carry vars only when given', async () => {
    const calls: [(x: Api, r: LogsRequest) => Promise<unknown>, string][] = [
      [(x, r) => x.queryLogs('demo', r), JSON.stringify(LOG_PAGE)],
      [(x, r) => x.queryVolume('demo', r), logVolumeRaw],
    ];
    for (const [call, body] of calls) {
      const { api: a, requests } = api(() => Promise.resolve(json(200, body)));
      await call(a, L);
      await call(a, { ...L, vars: { a: 'x' } });
      const first = JSON.parse((await requests[0]?.text()) ?? '{}') as Record<string, unknown>;
      const second = JSON.parse((await requests[1]?.text()) ?? '{}') as Record<string, unknown>;
      expect('vars' in first).toBe(false);
      expect(second['vars']).toEqual({ a: 'x' });
    }
  });

  it('H2: a streams golden decodes its planned', async () => {
    const r = await api(() => Promise.resolve(json(200, logStreamsRaw))).api.queryLogs('demo', L);
    expect(r.kind).toBe('streams');
    expect(r.planned).toEqual(LOG_PLANNED_TS);
  });

  it('H3: a metric golden decodes its planned', async () => {
    const r = await api(() => Promise.resolve(json(200, logMetricRaw))).api.queryLogs('demo', L);
    expect(r.kind).toBe('series');
    expect(r.planned.query).toBe('sum by (level) (count_over_time({app="x"}[1m]))');
  });

  it('H4: the volume golden decodes its planned', async () => {
    const r = await api(() => Promise.resolve(json(200, logVolumeRaw))).api.queryVolume('demo', L);
    expect(r.planned.bytes).toBe(81);
    expect(r.planned.expanded).toBe('{app="x"}');
  });

  it('H5: a LogQL error carries the decoded LogqlPlannedQuery', async () => {
    const e = await rejection(
      api(
        envelope(400, {
          code: 'invalid',
          message: 'parse error at byte 3',
          fields: [{ pointer: '/query', message_key: 'query.invalid' }],
          hint: { position: { offset: 3 } },
          planned: LOG_PLANNED,
        }),
      ).api.queryLogs('demo', L),
    );
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).kind).toBe('queryInvalid');
    expect((e as ApiError).detail.planned).toEqual(LOG_PLANNED_TS);
  });

  it('H6: a volume 413 is queryTooLong with its plan', async () => {
    const e = await rejection(
      api(
        envelope(413, {
          code: 'invalid',
          message: 'the planned query is over 65536 bytes',
          fields: [{ pointer: '/query', message_key: 'query.sent_too_large' }],
          planned: { query: 'q', expanded: 'q', bytes: 65572, step_ms: 5000 },
        }),
      ).api.queryVolume('demo', L),
    );
    expect((e as ApiError).kind).toBe('queryTooLong');
    expect((e as ApiError).detail.planned?.bytes).toBe(65572);
  });
});

describe('HttpApi planning (plan #112 A.7, A.11)', () => {
  const PLANNED = {
    query: 'rate(x_total{job="a"}[1m])',
    expanded: 'x_total{job="a"}',
    bytes: 26,
    value_type: 'vector',
    rate_candidate: true,
    rate_applied: true,
    histogram: false,
    step_ms: 5000,
    rate_window_ms: 60000,
  };
  const PLANNED_TS = {
    query: 'rate(x_total{job="a"}[1m])',
    expanded: 'x_total{job="a"}',
    bytes: 26,
    valueType: 'vector',
    rateCandidate: true,
    rateApplied: true,
    histogram: false,
    stepMs: 5000,
    rateWindowMs: 60000,
  };

  it('H1: the range body carries vars and rate only when given', async () => {
    const { api: a, requests } = api(() => Promise.resolve(json(200, counterRaw)));
    await a.queryRange('demo', {
      query: 'x_total',
      fromMs: 1,
      toMs: 2,
      widthPx: 1200,
      rate: false,
      vars: { a: '1' },
    });
    expect(await requests[0]?.text()).toBe(
      '{"query":"x_total","from":1,"to":2,"width_px":1200,"vars":{"a":"1"},"rate":false}',
    );
    const b = api(() => Promise.resolve(json(200, counterRaw)));
    await b.api.queryRange('demo', { query: 'x_total', fromMs: 1, toMs: 2, widthPx: 1200 });
    expect(await b.requests[0]?.text()).toBe('{"query":"x_total","from":1,"to":2,"width_px":1200}');
  });

  it('H1b: the bodies carry filters as {name, value} when given (#193)', async () => {
    const f = [{ key: 'env', value: 'prod' }];
    const { api: a, requests } = api(() => Promise.resolve(json(200, counterRaw)));
    await a.queryRange('demo', { query: 'x_total', fromMs: 1, toMs: 2, widthPx: 1200, filters: f });
    expect(await requests[0]?.text()).toBe(
      '{"query":"x_total","from":1,"to":2,"width_px":1200,"filters":[{"name":"env","value":"prod"}]}',
    );
    const b = api(() => Promise.resolve(json(200, gaugeRaw)));
    await b.api.queryInstant('demo', { query: 'q', atMs: 5, filters: f });
    expect(await b.requests[0]?.text()).toBe(
      '{"query":"q","at":5,"filters":[{"name":"env","value":"prod"}]}',
    );
    const c = api(() => Promise.resolve(json(200, counterRaw)));
    await c.api.queryRange('demo', {
      query: 'x_total',
      fromMs: 1,
      toMs: 2,
      widthPx: 1200,
      filters: [],
    });
    expect(await c.requests[0]?.text()).toBe('{"query":"x_total","from":1,"to":2,"width_px":1200}');
  });

  it('H2: the instant body carries step_ms', async () => {
    const { api: a, requests } = api(() => Promise.resolve(json(200, gaugeRaw)));
    await a.queryInstant('demo', { query: 'q', atMs: 5, stepMs: 15000 });
    expect(await requests[0]?.text()).toBe('{"query":"q","at":5,"step_ms":15000}');
  });

  it('H2b: the instant body carries range_ms (#563)', async () => {
    const { api: a, requests } = api(() => Promise.resolve(json(200, gaugeRaw)));
    await a.queryInstant('demo', { query: 'q', atMs: 5, stepMs: 15000, rangeMs: 3_600_000 });
    expect(await requests[0]?.text()).toBe(
      '{"query":"q","at":5,"step_ms":15000,"range_ms":3600000}',
    );
  });

  it('H3: the range golden decodes planned', async () => {
    const { api: a } = api(() => Promise.resolve(json(200, counterRaw)));
    const r = await a.queryRange('demo', R);
    expect(r.planned.query).toBe('sum by (job, instance) (rate(http_requests_total[5m]))');
    expect(r.planned.bytes).toBe(54);
    expect(r.planned.stepMs).toBe(15000);
    expect(r.planned.rateWindowMs).toBeUndefined();
  });

  it('H4: 413 sent_too_large is queryTooLong with the plan', async () => {
    const { api: a } = api(
      envelope(413, {
        code: 'invalid',
        message: 'the planned query is over 65536 bytes',
        fields: [{ pointer: '/query', message_key: 'query.sent_too_large' }],
        planned: { ...PLANNED, bytes: 65540 },
      }),
    );
    const e = (await rejection(a.queryRange('demo', R))) as ApiError;
    expect(e.kind).toBe('queryTooLong');
    expect(e.detail.planned?.bytes).toBe(65540);
  });

  it('H5: 400 variable.missing is invalid with the fields', async () => {
    const { api: a } = api(
      envelope(400, {
        code: 'invalid',
        message: 'no value for variable $r',
        fields: [{ pointer: '/vars/r', message_key: 'variable.missing' }],
      }),
    );
    const e = (await rejection(a.queryRange('demo', R))) as ApiError;
    expect(e.kind).toBe('invalid');
    expect(e.fields).toEqual([{ pointer: '/vars/r', messageKey: 'variable.missing' }]);
    expect(e.detail.planned).toBeUndefined();
  });

  it('H6: 502 with planned is unavailable with the plan and the hint', async () => {
    const { api: a } = api(
      envelope(502, {
        code: 'unavailable',
        message: 'm',
        hint: { reason: 'upstream_unreachable' },
        planned: PLANNED,
      }),
    );
    const e = (await rejection(a.queryRange('demo', R))) as ApiError;
    expect(e.kind).toBe('unavailable');
    expect(e.detail).toEqual({ hint: { reason: 'upstream_unreachable' }, planned: PLANNED_TS });
  });

  it('H7: a raw-byte position and the plan; a bad plan is left out', async () => {
    const body = {
      code: 'invalid',
      message: 'bad',
      fields: [{ pointer: '/query', message_key: 'query.invalid' }],
      hint: { position: { offset: 14 } },
      planned: PLANNED,
    };
    const e = (await rejection(api(envelope(400, body)).api.queryRange('demo', R))) as ApiError;
    expect(e.kind).toBe('queryInvalid');
    expect(e.detail.position).toBe(14);
    expect(e.detail.planned).toEqual(PLANNED_TS);
    const bad = { ...body, planned: { ...PLANNED, bytes: 'x' } };
    const e2 = (await rejection(api(envelope(400, bad)).api.queryRange('demo', R))) as ApiError;
    expect(e2.kind).toBe('queryInvalid');
    expect(e2.detail.position).toBe(14);
    expect(e2.detail.planned).toBeUndefined();
  });

  it('H8: 413 processing_cap is queryTooLong without a plan', async () => {
    const { api: a } = api(
      envelope(413, {
        code: 'invalid',
        message: 'm',
        fields: [{ pointer: '/query', message_key: 'query.too_large_to_plan' }],
        hint: { reason: 'processing_cap' },
      }),
    );
    const e = (await rejection(a.queryRange('demo', R))) as ApiError;
    expect(e.kind).toBe('queryTooLong');
    expect(e.detail.hint?.['reason']).toBe('processing_cap');
    expect(e.detail.planned).toBeUndefined();
  });
});

describe('HttpApi annotations (plan #64 Part C §3.5)', () => {
  it('listAnnotations', async () => {
    const list = {
      items: [
        {
          id: 'a1',
          at: 1,
          end_at: null,
          kind: 'deploy',
          text: 'v2.31',
          tags: ['ci'],
          entity: null,
        },
      ],
      truncated: false,
      applied: {},
      next: null,
      orgWideHidden: 0,
    };
    const ok = api(() => Promise.resolve(json(200, list)));
    expect(await ok.api.listAnnotations('demo', { fromMs: 1, toMs: 2 })).toEqual(list);
    expect(
      ok.requests.map((r) => `${r.method} ${new URL(r.url).pathname}${new URL(r.url).search}`),
    ).toEqual(['GET /api/dash/v1/annotations?from=1&to=2']);
    const down = api(() =>
      Promise.resolve(
        json(503, { error: { code: 'unavailable', message: 'configuration store unavailable' } }),
      ),
    );
    expect(
      isApiError(
        await rejection(down.api.listAnnotations('demo', { fromMs: 1, toMs: 2 })),
        'unavailable',
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Plan #68 D2 §4.1, §4.4: the DSF path of queryRange, with a fake engine behind `streamDecoder`.

const DSF_CT = 'application/vnd.pulsus.dash-stream;v=1';
const RANGE_ROUTE = '/api/dash/v1/query/promql/range';

type Outcome =
  | { readonly kind: 'decoded'; readonly m: DecodedRange }
  | { readonly kind: 'declined'; readonly reason: 'limit' | 'ids' | 'busy' | 'gone' }
  | { readonly kind: 'failed'; readonly failure: 'error' | 'invalid' };

/** The engine side of one decode, as the MT backend's session behaves. */
class FakeSession implements DecodeSession {
  readonly posts: ArrayBuffer[] = [];
  ended = false;
  aborted = false;
  /** Credit each read at once (else `credit()` does). */
  autoCredit = true;
  private credit: (n: number) => void = () => undefined;
  private settle: { ok: (m: DecodedRange) => void; no: (e: unknown) => void } = {
    ok: () => undefined,
    no: () => undefined,
  };
  readonly result: Promise<DecodedRange>;

  constructor(
    private readonly outcome: Outcome,
    credit = true,
    /** Called at `end`, before the result settles (an abort racing the last read). */
    private readonly onEnd?: () => void,
  ) {
    this.autoCredit = credit;
    this.result = new Promise((ok, no) => {
      this.settle = { ok, no };
    });
    this.result.catch(() => undefined);
  }
  post(buf: ArrayBuffer): void {
    this.posts.push(buf);
    if (this.autoCredit) {
      queueMicrotask(() => {
        this.credit(buf.byteLength);
      });
    }
  }
  end(): void {
    this.ended = true;
    this.onEnd?.();
    this.finish();
  }
  abort(): void {
    this.aborted = true;
  }
  onCredit(cb: (bytes: number) => void): void {
    this.credit = cb;
  }
  /** Credits `n` bytes now. */
  give(n: number): void {
    this.credit(n);
  }
  posted(): number {
    return this.posts.reduce((n, b) => n + b.byteLength, 0);
  }
  private finish(): void {
    const o = this.outcome;
    if (o.kind === 'decoded') this.settle.ok(o.m);
    else if (o.kind === 'declined')
      this.settle.no(
        Object.assign(new Error(o.reason), { name: 'EngineDeclined', reason: o.reason }),
      );
    else
      this.settle.no(
        Object.assign(new Error('bad offsets'), { name: 'DecodeFailed', kind: o.failure }),
      );
  }
}

/** A DSF response whose body yields `reads` (each enqueued as given) and counts its pulls. */
function dsfResponse(reads: readonly Uint8Array[]): { res: Response; pulls: () => number } {
  let i = 0;
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      pulls++;
      const r = reads[i++];
      if (r === undefined) c.close();
      else c.enqueue(r);
    },
  });
  return {
    res: new Response(body, { status: 200, headers: { 'Content-Type': DSF_CT } }),
    pulls: () => pulls,
  };
}

const TWO = decodedMessage('two-series');
const TWO_JSON = routeJson('two-series');

/** An HttpApi with a fake engine: each `open` makes a session of the next outcome. */
function dsfApi(
  outcomes: Outcome[],
  responses: (() => Response)[],
  o: { credit?: boolean; busy?: boolean; onEnd?: () => void } = {},
) {
  const sessions: FakeSession[] = [];
  const registered: unknown[] = [];
  const released: DecodedRange[] = [];
  setRangeDecoder(
    streamDecoder(
      () => {
        if (o.busy === true) {
          throw Object.assign(new Error('busy'), { name: 'EngineDeclined', reason: 'busy' });
        }
        const s = new FakeSession(
          outcomes[sessions.length] ?? outcomes[0] ?? { kind: 'declined', reason: 'gone' },
          o.credit ?? true,
          o.onEnd,
        );
        sessions.push(s);
        return s;
      },
      (series) => registered.push(series),
      (m) => released.push(m),
    ),
  );
  let n = 0;
  const t = api(() => Promise.resolve((responses[n++] ?? (() => json(200, TWO_JSON)))()));
  return { ...t, sessions, registered, released };
}

const accept = (r: Request | undefined) => r?.headers.get('Accept') ?? '';

describe('backtest chunk (#578 §3.3)', () => {
  afterEach(() => {
    setRangeDecoder(null);
    vi.restoreAllMocks();
  });

  it('zero-tick DSF answer', async () => {
    const t = dsfApi(
      [{ kind: 'decoded', m: TWO }],
      [
        () =>
          new Response('{"ticks":0}', {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'X-Pulsus-Ticks': '0' },
          }),
      ],
    );
    const r = await t.api.backtestChunk({
      draft: {
        kind: 'threshold',
        queries: [{ ref: 'A', lang: 'promql', text: 'up' }],
        condition: { ref: 'A' },
        interval: '1m',
      },
      ownerTeam: 'payments',
      from: 1_767_268_818_000,
      to: 1_767_268_876_999,
    });
    expect(r).toEqual({ ticks: 0 });
    expect(accept(t.requests[0])).toBe(DSF_ACCEPT);
    expect(new URL(t.requests[0]?.url ?? '').pathname).toBe('/api/dash/v1/alerting/backtest');
    // No decoder session: the header is read before any decode.
    expect(t.sessions).toHaveLength(0);
    expect(t.registered).toEqual([]);
  });
});

it('a backtest chunk that timed out at the server is a timeout (#814)', async () => {
  const late = envelope(504, { code: 'unavailable', message: 'the query timed out' });
  const e = await rejection(
    api(late).api.backtestChunk({
      draft: {
        kind: 'threshold',
        queries: [{ ref: 'A', lang: 'promql', text: 'up' }],
        condition: { ref: 'A' },
        interval: '1m',
      },
      ownerTeam: 'payments',
      from: 0,
      to: 60_000,
    }),
  );
  expect((e as ApiError).kind).toBe('timeout');
});

describe('query range dsf (plan #68 D2 §4.1, §4.4)', () => {
  afterEach(() => {
    setRangeDecoder(null);
    vi.restoreAllMocks();
  });

  it('query range dsf: no decoder → JSON, no DSF Accept', async () => {
    const { api: a, requests } = api(() => Promise.resolve(json(200, TWO_JSON)));
    const r = await a.queryRange('demo', R);
    expect(r.series).toHaveLength(2);
    expect(accept(requests[0])).not.toContain('dash-stream');
  });

  it('query range dsf: a decoder → DSF Accept, the decoded result, registered by identity', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_795_093_200_000);
    const t = dsfApi([{ kind: 'decoded', m: TWO }], [() => dsfResponse([new Uint8Array(64)]).res]);
    const r = await t.api.queryRange('demo', R);
    expect(accept(t.requests[0])).toBe(DSF_ACCEPT);
    expect(r).toEqual(rangeFromDecoded(TWO, 1_795_093_200_000));
    expect(t.registered).toEqual([r.series]);
    expect(t.registered[0]).toBe(r.series);
    expect(t.sessions[0]?.ended).toBe(true);
    expect(t.requests).toHaveLength(1);
  });

  it('query range dsf: 400 → the envelope error', async () => {
    const f = JSON.parse(routeJson('err-query-invalid')) as { status: number; body: unknown };
    const t = dsfApi([], [() => json(f.status, f.body)]);
    const e = (await rejection(t.api.queryRange('demo', R))) as ApiError;
    expect(e.kind).toBe('queryInvalid');
    expect(t.sessions).toHaveLength(0);
  });

  for (const reason of ['limit', 'ids', 'busy', 'gone'] as const) {
    it(`query range dsf: ${reason} → exactly one JSON retry`, async () => {
      const t = dsfApi(
        [{ kind: 'declined', reason }],
        [() => dsfResponse([new Uint8Array(64)]).res, () => json(200, TWO_JSON)],
      );
      const before = { ...decodeStats.retriedBy };
      const mark = vi.spyOn(performance, 'mark');
      const r = await t.api.queryRange('demo', R);
      expect(r.series).toHaveLength(2);
      expect(t.requests).toHaveLength(2);
      // #556: the probe counts the JSON retries by reason.
      expect(decodeStats.retriedBy).toEqual({ ...before, [reason]: before[reason] + 1 });
      // #609: and the page's telemetry names the reason, in every build.
      const marks = mark.mock.calls.filter((c) => c[0] === 'rum:dsf_declined');
      expect(marks.map((c) => (c[1] as { detail: unknown }).detail)).toEqual([
        { route: RANGE_ROUTE, reason },
      ]);
      expect(accept(t.requests[0])).toBe(DSF_ACCEPT);
      expect(accept(t.requests[1])).not.toContain('dash-stream');
      expect(t.registered).toEqual([]);
    });
  }

  it('invalid_body: invalid → internal, one rum:wire_invalid with the route, no retry; a limit still retries', async () => {
    const mark = vi.spyOn(performance, 'mark');
    const t = dsfApi(
      [{ kind: 'failed', failure: 'invalid' }],
      [() => dsfResponse([new Uint8Array(64)]).res],
    );
    const e = (await rejection(t.api.queryRange('demo', R))) as ApiError;
    expect(e).toBeInstanceOf(ApiError);
    expect(e.kind).toBe('internal');
    expect(t.requests).toHaveLength(1);
    const marks = mark.mock.calls.filter((c) => c[0] === 'rum:wire_invalid');
    expect(marks).toHaveLength(1);
    expect((marks[0]?.[1] as { detail: { route: string } }).detail.route).toBe(RANGE_ROUTE);
    const l = dsfApi(
      [{ kind: 'declined', reason: 'limit' }],
      [() => dsfResponse([new Uint8Array(64)]).res, () => json(200, TWO_JSON)],
    );
    await l.api.queryRange('demo', R);
    expect(l.requests).toHaveLength(2);
  });

  for (const [what, planned] of [
    ['missing', null],
    ['malformed', '{'],
    [
      'rejected',
      '{"query":"q","expanded":"q","bytes":1,"value_type":7,"rate_candidate":false,"rate_applied":false,"histogram":false}',
    ],
  ] as const) {
    it(`invalid_planned: ${what} → internal, one rum:wire_invalid, no JSON request`, async () => {
      const mark = vi.spyOn(performance, 'mark');
      const m: DecodedRange = { ...TWO, head: { ...TWO.head, planned } };
      const t = dsfApi([{ kind: 'decoded', m }], [() => dsfResponse([new Uint8Array(8)]).res]);
      const e = (await rejection(t.api.queryRange('demo', R))) as ApiError;
      expect(e.kind).toBe('internal');
      expect(t.requests).toHaveLength(1);
      expect(mark.mock.calls.filter((c) => c[0] === 'rum:wire_invalid')).toHaveLength(1);
      expect(t.registered).toEqual([]);
      // Review r1 #2: the worker's chunk of the refused result is released at once.
      expect(t.released).toEqual([m]);
    });
  }

  it('release: an abort racing the last read releases the result that arrived anyway', async () => {
    const ctrl = new AbortController();
    const t = dsfApi([{ kind: 'decoded', m: TWO }], [() => dsfResponse([new Uint8Array(8)]).res], {
      onEnd: () => {
        ctrl.abort();
      },
    });
    const e = await rejection(t.api.queryRange('demo', R, ctrl.signal));
    expect((e as { name?: string }).name).toBe('AbortError');
    await vi.waitFor(() => {
      expect(t.released).toEqual([TWO]);
    });
    expect(t.registered).toEqual([]);
  });

  it('release: a decoded result is not released', async () => {
    const t = dsfApi([{ kind: 'decoded', m: TWO }], [() => dsfResponse([new Uint8Array(8)]).res]);
    await t.api.queryRange('demo', R);
    expect(t.released).toEqual([]);
  });

  it('query range dsf: two slow streams pause at the threshold and resume on credit', async () => {
    const MiB = 1 << 20;
    const reads = () => Array.from({ length: 6 }, () => new Uint8Array(3 * MiB));
    const a = dsfResponse(reads());
    const b = dsfResponse(reads());
    const t = dsfApi(
      [
        { kind: 'decoded', m: TWO },
        { kind: 'decoded', m: TWO },
      ],
      [() => a.res, () => b.res],
      { credit: false },
    );
    const pa = t.api.queryRange('demo', R);
    const pb = t.api.queryRange('demo', R);
    await vi.waitFor(() => {
      expect(t.sessions).toHaveLength(2);
    });
    // Each stream stops once 8 MiB or more is outstanding: three reads of 3 MiB.
    await vi.waitFor(() => {
      for (const s of t.sessions) expect(s.posted()).toBe(9 * MiB);
    });
    const before = t.sessions.map((s) => s.posted());
    await new Promise((r) => setTimeout(r, 20));
    expect(t.sessions.map((s) => s.posted())).toEqual(before);
    for (const s of t.sessions) {
      s.autoCredit = true;
      s.give(s.posted());
    }
    await Promise.all([pa, pb]);
    for (const s of t.sessions) expect(s.posted()).toBe(18 * MiB);
  });

  it('query range dsf: a 12 MiB read, and a read past the room left, are posted whole', async () => {
    const MiB = 1 << 20;
    const t = dsfApi(
      [{ kind: 'decoded', m: TWO }],
      [() => dsfResponse([new Uint8Array(7 * MiB), new Uint8Array(12 * MiB)]).res],
    );
    await t.api.queryRange('demo', R);
    expect(t.sessions[0]?.posts.map((b) => b.byteLength)).toEqual([7 * MiB, 12 * MiB]);
  });

  it('query range dsf: a view with a byte offset is posted as its exact bytes', async () => {
    const backing = new Uint8Array(32).map((_, i) => i);
    const view = new Uint8Array(backing.buffer, 4, 10);
    const t = dsfApi([{ kind: 'decoded', m: TWO }], [() => dsfResponse([view]).res]);
    await t.api.queryRange('demo', R);
    const posted = t.sessions[0]?.posts[0];
    expect(posted?.byteLength).toBe(10);
    expect(Array.from(new Uint8Array(posted ?? new ArrayBuffer(0)))).toEqual([
      4, 5, 6, 7, 8, 9, 10, 11, 12, 13,
    ]);
  });

  it('query range dsf: abort while paused cancels the reader and posts the abort', async () => {
    const MiB = 1 << 20;
    const reads = Array.from({ length: 6 }, () => new Uint8Array(4 * MiB));
    let cancelled = false;
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        const r = reads[i++];
        if (r === undefined) c.close();
        else c.enqueue(r);
      },
      cancel() {
        cancelled = true;
      },
    });
    const t = dsfApi(
      [{ kind: 'decoded', m: TWO }],
      [() => new Response(body, { status: 200, headers: { 'Content-Type': DSF_CT } })],
      { credit: false },
    );
    const ctrl = new AbortController();
    const p = t.api.queryRange('demo', R, ctrl.signal);
    await vi.waitFor(() => {
      expect(t.sessions).toHaveLength(1);
    });
    const s = t.sessions[0];
    await vi.waitFor(() => {
      expect(s?.posted()).toBeGreaterThanOrEqual(PAUSE_THRESHOLD_BYTES);
    });
    ctrl.abort();
    const e = await rejection(p);
    expect((e as { name?: string }).name).toBe('AbortError');
    expect(s?.aborted).toBe(true);
    expect(cancelled).toBe(true);
  });

  it('query range dsf: busy → JSON with no DSF bytes read', async () => {
    const dsf = dsfResponse([new Uint8Array(64)]);
    const t = dsfApi([], [() => dsf.res, () => json(200, TWO_JSON)], { busy: true });
    const r = await t.api.queryRange('demo', R);
    expect(r.series).toHaveLength(2);
    expect(t.requests).toHaveLength(2);
    expect(dsf.pulls()).toBeLessThanOrEqual(1);
    expect(t.sessions).toHaveLength(0);
  });

  it('read over max_chunk: not posted; the reader cancelled, the abort posted, the JSON retry renders', async () => {
    // A view that claims MAX_CHUNK + 1 bytes (nothing of that size is allocated here).
    const big = { byteLength: MAX_CHUNK + 1, byteOffset: 0, buffer: { byteLength: MAX_CHUNK + 1 } };
    let cancelled = false;
    const body = new ReadableStream<unknown>({
      pull(c) {
        c.enqueue(big);
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = new Response(null, { status: 200, headers: { 'Content-Type': DSF_CT } });
    Object.defineProperty(res, 'body', { value: body });
    const t = dsfApi([{ kind: 'decoded', m: TWO }], [() => res, () => json(200, TWO_JSON)]);
    const r = await t.api.queryRange('demo', R);
    expect(r.series).toHaveLength(2);
    expect(t.requests).toHaveLength(2);
    expect(t.sessions[0]?.posts).toEqual([]);
    expect(t.sessions[0]?.aborted).toBe(true);
    expect(cancelled).toBe(true);
  });
});

describe('HttpApi range store wire (#304 §A.1, §A.2)', () => {
  const withScope = (status: number, body: unknown): Response =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: {
        'Content-Type': 'application/json',
        'X-Pulsus-Scope-Epoch': '00112233445566ff',
        'X-Pulsus-Scope-Seq': '7',
      },
    });

  it('range body', async () => {
    const { api: a, requests } = api(() => Promise.resolve(json(200, counterRaw)));
    await a.queryRange('demo', { ...R, stepMs: 15_000, rangeMs: 3_600_000, priority: 'low' });
    expect(await requests[0]?.text()).toBe(
      '{"query":"up","from":1,"to":2,"width_px":3,"step_ms":15000,"range_ms":3600000}',
    );
    expect((requests[0] as (Request & { priority?: string }) | undefined)?.priority ?? 'low').toBe(
      'low',
    );
  });

  it('a data interval and a least step (ADR-0092), each where the route takes it', async () => {
    const scrapeMs = 60_000;
    const a = api(() => Promise.resolve(json(200, counterRaw)));
    await a.api.queryRange('demo', { ...R, stepMs: 60_000, scrapeMs });
    expect(await a.requests[0]?.text()).toBe(
      '{"query":"up","from":1,"to":2,"width_px":3,"step_ms":60000,"scrape_ms":60000}',
    );
    const b = api(() => Promise.resolve(json(200, gaugeRaw)));
    await b.api.queryInstant('demo', { query: 'q', atMs: 5, stepMs: 60_000, scrapeMs });
    expect(await b.requests[0]?.text()).toBe(
      '{"query":"q","at":5,"step_ms":60000,"scrape_ms":60000}',
    );
    const c = api(() => Promise.resolve(json(200, LOG_PAGE)));
    await c.api.queryLogs('demo', { ...L, minStepMs: 300_000, scrapeMs });
    expect(await c.requests[0]?.text()).toBe(
      '{"query":"{app=\\"x\\"}","from":1,"to":2,"width_px":3,"min_step_ms":300000,"scrape_ms":60000}',
    );
  });

  it('scope header', async () => {
    const ok = api(() => Promise.resolve(withScope(200, counterRaw)));
    const r = await ok.api.queryRange('demo', R);
    expect(r.scope).toEqual({ epoch: '00112233445566ff', seq: 7 });
    const plain = api(() => Promise.resolve(json(200, counterRaw)));
    expect((await plain.api.queryRange('demo', R)).scope ?? null).toBeNull();
    const denied = api(() =>
      Promise.resolve(
        withScope(403, {
          error: { code: 'scope_denied', message: 'data scopes are not supported yet' },
        }),
      ),
    );
    const e = (await rejection(denied.api.queryRange('demo', R))) as ApiError;
    expect(e.kind).toBe('scopeDenied');
    expect(e.scope).toEqual({ epoch: '00112233445566ff', seq: 7 });
  });

  it('bootstrap scope epoch', async () => {
    const { api: a } = api(() =>
      Promise.resolve(
        json(200, {
          ...BOOTSTRAP,
          tenants: [{ ...BOOTSTRAP.tenants[0], scope_epoch: 'aa', scope_seq: 3 }],
        }),
      ),
    );
    const s = await a.getSession();
    expect(s.tenants[0]?.scopeEpoch).toBe('aa');
    expect(s.tenants[0]?.scopeSeq).toBe(3);
  });

  it('bootstrap http2 limits (#554)', async () => {
    const session = async (body: unknown) =>
      api(() => Promise.resolve(json(200, body))).api.getSession();
    expect(
      (await session({ ...BOOTSTRAP, http2_limits: { in_flight: 24, low_in_flight: 12 } }))
        .http2Limits,
    ).toEqual({ inFlight: 24, lowInFlight: 12 });
    // Absent (an old BFF) or out of bounds: none, so the scheduler keeps its HTTP/1.1 caps.
    expect((await session(BOOTSTRAP)).http2Limits).toBeUndefined();
    for (const bad of [
      { in_flight: 5, low_in_flight: 4 },
      { in_flight: 65, low_in_flight: 10 },
      { in_flight: 16, low_in_flight: 16 },
      { in_flight: 16, low_in_flight: 0 },
      { in_flight: 16.5, low_in_flight: 10 },
    ]) {
      expect((await session({ ...BOOTSTRAP, http2_limits: bad })).http2Limits).toBeUndefined();
    }
  });
});

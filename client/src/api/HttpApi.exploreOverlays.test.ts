/**
 * `getExploreAlertOverlays` over HTTP (#647 §3.1): the tenant, the four hashes as repeated `hash`
 * in order and the window as ms, the prior answer's ETag as If-None-Match, a 304 answering the
 * prior object itself, and 400, 404 and 503 mapped.
 */
import createClient from 'openapi-fetch';
import { describe, expect, it } from 'vitest';
import type { Api } from './Api';
import type { paths } from './gen/schema';
import { HttpApi } from './HttpApi';
import { ApiError } from './types';

const BODY = { tenant: 'demo', from: 1000, to: 2000, rules: [] };
const HASHES = ['a', 'b', 'c', 'd'].map((c) => `sha256:${c.repeat(64)}`);

function api(fake: (req: Request) => Promise<Response>): { api: Api; requests: Request[] } {
  const requests: Request[] = [];
  const client = createClient<paths>({
    baseUrl: 'http://localhost',
    fetch: (req: Request) => {
      requests.push(req.clone());
      return fake(req);
    },
  });
  return { api: new HttpApi(client), requests };
}

describe('HttpApi Explore overlays', () => {
  it('sends the tenant, the hashes in order and the window; a 304 is the prior object', async () => {
    let status = 200;
    const t = api(() =>
      Promise.resolve(
        status === 304
          ? new Response(null, { status: 304, headers: { ETag: 'W/"e1"' } })
          : new Response(JSON.stringify(BODY), {
              status: 200,
              headers: { 'Content-Type': 'application/json', ETag: 'W/"e1"' },
            }),
      ),
    );
    const w = { fromMs: 1000, toMs: 2000 };
    const first = await t.api.getExploreAlertOverlays('demo', HASHES, w);
    expect(first).toEqual({ ...BODY, etag: 'W/"e1"' });
    const u = new URL(t.requests[0]?.url ?? '');
    expect(u.pathname).toBe('/api/dash/v1/alerting/explore/overlays');
    expect(u.searchParams.get('tenant')).toBe('demo');
    expect(u.searchParams.getAll('hash')).toEqual(HASHES);
    expect(u.searchParams.get('from')).toBe('1000');
    expect(u.searchParams.get('to')).toBe('2000');
    expect(t.requests[0]?.headers.get('If-None-Match')).toBeNull();
    status = 304;
    const again = await t.api.getExploreAlertOverlays('demo', HASHES, w, first);
    expect(again).toBe(first);
    expect(t.requests[1]?.headers.get('If-None-Match')).toBe('W/"e1"');
  });

  it('maps 400, 404 and 503', async () => {
    for (const [status, kind] of [
      [400, 'invalid'],
      [404, 'notFound'],
      [503, 'unavailable'],
    ] as const) {
      const t = api(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { code: 'x', message: 'm' } }), {
            status,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      );
      const e = await t.api
        .getExploreAlertOverlays('demo', HASHES, { fromMs: 1, toMs: 2 })
        .catch((x: unknown) => x);
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).kind).toBe(kind);
    }
  });
});

/**
 * `getBoardAlertOverlays` over HTTP (#526 §3.1): the window as ms, the prior answer's ETag as
 * If-None-Match, a 304 answering the prior object itself, and the errors as the rule routes'.
 */
import createClient from 'openapi-fetch';
import { describe, expect, it } from 'vitest';
import type { Api } from './Api';
import type { paths } from './gen/schema';
import { HttpApi } from './HttpApi';
import { ApiError } from './types';

const BODY = { board: 'b-1', from: 1000, to: 2000, rules: [] };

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

describe('HttpApi board overlays', () => {
  it('sends the window and the prior ETag; a 304 is the prior object', async () => {
    let status = 200;
    const t = api(() =>
      Promise.resolve(
        status === 304
          ? new Response(null, { status: 304, headers: { ETag: 'W/"abc"' } })
          : new Response(JSON.stringify(BODY), {
              status: 200,
              headers: { 'Content-Type': 'application/json', ETag: 'W/"abc"' },
            }),
      ),
    );
    const first = await t.api.getBoardAlertOverlays('b-1', { fromMs: 1000, toMs: 2000 });
    expect(first).toEqual({ ...BODY, etag: 'W/"abc"' });
    const u = new URL(t.requests[0]?.url ?? '');
    expect(u.pathname).toBe('/api/dash/v1/alerting/boards/b-1/overlays');
    expect(u.searchParams.get('from')).toBe('1000');
    expect(u.searchParams.get('to')).toBe('2000');
    expect(t.requests[0]?.headers.get('If-None-Match')).toBeNull();
    status = 304;
    const again = await t.api.getBoardAlertOverlays('b-1', { fromMs: 1000, toMs: 2000 }, first);
    expect(again).toBe(first);
    expect(t.requests[1]?.headers.get('If-None-Match')).toBe('W/"abc"');
  });

  it('maps 404 and 503', async () => {
    for (const [status, kind] of [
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
        .getBoardAlertOverlays('b-1', { fromMs: 1, toMs: 2 })
        .catch((x: unknown) => x);
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).kind).toBe(kind);
    }
  });
});

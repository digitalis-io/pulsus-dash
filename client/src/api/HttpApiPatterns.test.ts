// unit:log-patterns-view (#376 §5.1): `HttpApi.queryPatterns`, the body of
// POST …/query/logql/patterns and its errors (T26-041, T26 §5.5).
import createClient from 'openapi-fetch';
import { describe, expect, it } from 'vitest';
import { patternsBody, patternsR } from '../test/patternsFixture';
import type { paths } from './gen/schema';
import { HttpApi } from './HttpApi';
import { ApiError } from './types';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function api(fake: () => Promise<Response>): { api: HttpApi; requests: Request[] } {
  const requests: Request[] = [];
  const client = createClient<paths>({
    baseUrl: 'http://localhost',
    fetch: (req: Request) => {
      requests.push(req);
      return fake();
    },
  });
  return { api: new HttpApi(client), requests };
}

describe('unit:log-patterns-view (queryPatterns body)', () => {
  it('a minimal request: query, from, to and baseline; the tenant in the query', async () => {
    const { api: a, requests } = api(() => Promise.resolve(json(200, patternsBody())));
    const r = await a.queryPatterns('demo', {
      query: '{app="checkout"}',
      fromMs: 1,
      toMs: 2,
      baseline: '7d',
    });
    expect(r).toEqual(patternsR());
    const req = requests[0];
    const url = new URL(req?.url ?? 'http://x/');
    expect(url.pathname).toBe('/api/dash/v1/query/logql/patterns');
    expect(url.searchParams.get('tenant')).toBe('demo');
    expect(await req?.text()).toBe(
      '{"query":"{app=\\"checkout\\"}","from":1,"to":2,"baseline":"7d"}',
    );
  });

  it('a full request: templates, timeout_ms, vars and filters', async () => {
    const { api: a, requests } = api(() =>
      Promise.resolve(json(200, { kind: 'pipeline', planned: patternsBody()['planned'] })),
    );
    await a.queryPatterns('demo', {
      query: '{app="$app"} |= "x"',
      fromMs: 1,
      toMs: 2,
      baseline: 'prev',
      templates: ['GET <_>'],
      timeoutMs: 700,
      vars: { app: 'checkout' },
      filters: [{ key: 'env', value: 'prod' }],
    });
    expect(JSON.parse((await requests[0]?.text()) ?? '')).toEqual({
      query: '{app="$app"} |= "x"',
      from: 1,
      to: 2,
      baseline: 'prev',
      templates: ['GET <_>'],
      timeout_ms: 700,
      vars: { app: 'checkout' },
      filters: [{ name: 'env', value: 'prod' }],
    });
  });

  it('a 400 is an ApiError with the decoded plan', async () => {
    const { api: a } = api(() =>
      Promise.resolve(
        json(400, {
          error: {
            code: 'invalid',
            message: 'too many templates',
            fields: [{ pointer: '/templates', message_key: 'patterns.templates' }],
            planned: { query: 'q', expanded: 'q', bytes: 1, step_ms: 60000 },
          },
        }),
      ),
    );
    const e = await a
      .queryPatterns('demo', { query: 'q', fromMs: 1, toMs: 2, baseline: '7d' })
      .then(
        () => null,
        (x: unknown) => x,
      );
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).detail.planned).toEqual({
      query: 'q',
      expanded: 'q',
      bytes: 1,
      stepMs: 60000,
    });
  });
});

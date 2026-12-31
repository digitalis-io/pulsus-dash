/** `unit:saved-query-http`: the state goes in `If-Match`, and each refusal is an error of its own. */
import createClient from 'openapi-fetch';
import { describe, expect, it } from 'vitest';
import type { paths } from '../gen/schema';
import { isUidTaken, SavedQueryStaleError, type SavedQuery } from '../savedQueries';
import { HttpSavedQueries } from './savedQueries';

const Q: SavedQuery = {
  uid: 'q-1',
  title: 'Errors',
  area: 'shared',
  etag: '8',
  updated_at: '2026-11-19T13:00:00Z',
  updated_by: { kind: 'user', name: 'Lee' },
  spec: { lang: 'promql', queries: [{ ref: 'A', text: 'up' }] },
};

function answering(status: number, body: object | null) {
  const asked: string[] = [];
  const client = createClient<paths>({
    baseUrl: 'http://bff.test',
    fetch: async (r) => {
      const { pathname, search } = new URL(r.url);
      const match = r.headers.get('If-Match');
      asked.push([r.method, pathname + search, match, await r.text()].filter(Boolean).join(' '));
      return body === null ? new Response(null, { status }) : Response.json(body, { status });
    },
  });
  return { api: new HttpSavedQueries(client), asked };
}
const refusal = (reason: string, more = {}) => ({
  error: { code: 'conflict', message: 'no', hint: { reason } },
  ...more,
});

describe('unit:saved-query-http', () => {
  it('asks each route as it is', async () => {
    const list = answering(200, { items: [], private: true });
    expect(await list.api.list('logql')).toEqual({ items: [], private: true });
    expect(list.asked).toEqual(['GET /api/dash/v1/saved-queries?lang=logql']);
    const one = answering(200, Q);
    expect(await one.api.get('q-1')).toEqual(Q);
    const made = answering(201, Q);
    const { uid, title, area, spec } = Q;
    expect(await made.api.create({ uid, title, area, spec })).toEqual(Q);
    expect(made.asked[0]).toContain('POST /api/dash/v1/saved-queries {"uid":"q-1"');
    const changed = answering(200, { saved_query: Q, changed: true });
    expect(await changed.api.update('q-1', '7', { title: 'Errors' })).toEqual(Q);
    expect(changed.asked).toEqual(['PATCH /api/dash/v1/saved-queries/q-1 "7" {"title":"Errors"}']);
    const gone = answering(204, null);
    await gone.api.remove('q-1', '8');
    expect(gone.asked).toEqual(['DELETE /api/dash/v1/saved-queries/q-1 "8"']);
  });

  it('a state from before brings what is there now, for a delete too', async () => {
    const { api } = answering(409, refusal('stale', { current: Q }));
    for (const p of [api.update('q-1', '7', { title: 'x' }), api.remove('q-1', '7')]) {
      const e: unknown = await p.catch((x: unknown) => x);
      expect(e).toBeInstanceOf(SavedQueryStaleError);
      expect((e as SavedQueryStaleError).current).toEqual(Q);
      expect(isUidTaken(e)).toBe(false);
    }
  });

  it('a uid in use is told apart', async () => {
    const { api } = answering(409, refusal('uid_taken'));
    const { uid, title, area, spec } = Q;
    const e: unknown = await api.create({ uid, title, area, spec }).catch((x: unknown) => x);
    expect(isUidTaken(e)).toBe(true);
  });
});

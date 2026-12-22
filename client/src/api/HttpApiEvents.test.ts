/** The alert event list over HTTP (#792 §3.3): the question, the ETag and the refusals. */
import createClient from 'openapi-fetch';
import { describe, expect, it } from 'vitest';
import type { paths } from './gen/schema';
import { HttpApi } from './HttpApi';

const EMPTY = { items: [], firingNow: 0, gaps: [] };

function api(...answers: (() => Response)[]): { api: HttpApi; requests: Request[] } {
  const requests: Request[] = [];
  const client = createClient<paths>({
    baseUrl: 'http://localhost',
    fetch: (req: Request) => {
      requests.push(req.clone());
      const next = answers.shift();
      return next === undefined ? Promise.reject(new TypeError('failed')) : Promise.resolve(next());
    },
  });
  return { api: new HttpApi(client), requests };
}
const json = (status: number, body: unknown, etag?: string) => (): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...(etag === undefined ? {} : { ETag: etag }) },
  });

describe('listAlertEvents', () => {
  it('asks with every filter, and with the ETag of the last answer', async () => {
    const s = api(json(200, EMPTY, 'W/"a"'), () => new Response(null, { status: 304 }));
    const q = {
      from: 1,
      state: ['firing', 'nodata'],
      severity: ['SEV1'],
      rule: ['a', 'b'],
      labels: ['env=prod', 'pod!=x'],
      q: 'p99 é',
      limit: 50,
      cursor: 'c',
    } as const;
    const page = await s.api.listAlertEvents(q);
    expect(page).toEqual({ ...EMPTY, etag: 'W/"a"' });
    const url = new URL(s.requests[0]?.url ?? '');
    expect(url.pathname).toBe('/api/dash/v1/alerting/events');
    expect([...url.searchParams].sort()).toEqual([
      ['cursor', 'c'],
      ['from', '1'],
      ['labels', 'env=prod'],
      ['labels', 'pod!=x'],
      ['limit', '50'],
      ['q', 'p99 é'],
      ['rule', 'a'],
      ['rule', 'b'],
      ['severity', 'SEV1'],
      ['state', 'firing,nodata'],
    ]);
    expect(s.requests[0]?.headers.get('If-None-Match')).toBeNull();
    // Unchanged: the very same object.
    expect(await s.api.listAlertEvents(q, page)).toBe(page);
    expect(s.requests[1]?.headers.get('If-None-Match')).toBe('W/"a"');
  });

  it.each([
    [400, 'invalid'],
    [403, 'forbidden'],
    [404, 'notFound'],
    [503, 'unavailable'],
  ])('%d is a failure, never an empty list', async (status, kind) => {
    const s = api(json(status, { error: { code: 'x', message: 'no' } }));
    await expect(s.api.listAlertEvents({ from: 1 })).rejects.toMatchObject({ kind });
    await expect(s.api.listAlertEvents({ from: 1 })).rejects.toMatchObject({ kind: 'network' });
  });
});

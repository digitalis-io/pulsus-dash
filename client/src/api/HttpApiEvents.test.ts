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
  it('tells a restricted data scope from another refusal', async () => {
    const no = (code: string) => json(403, { error: { code, message: 'no' } });
    const s = api(no('scope_denied'), no('forbidden'));
    await expect(s.api.listAlertEvents({ from: 1 })).rejects.toMatchObject({ kind: 'scopeDenied' });
    await expect(s.api.listAlertEvents({ from: 1 })).rejects.toMatchObject({ kind: 'forbidden' });
  });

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

describe('an event’s page (#792 §3.4)', () => {
  const REF = { rule: 'checkout', instance: 'ab'.repeat(16), at: 1_700_000_000_000 };
  const EVENT = `/api/dash/v1/alerting/events/checkout/${REF.instance}/1700000000000`;

  it('reads it with its ETag, and names why it isn’t there', async () => {
    const hint = { reason: 'history.event.outOfRetention', oldest: 5 };
    const s = api(
      json(200, { at: 1 }, 'W/"a"'),
      () => new Response(null, { status: 304 }),
      json(404, { error: { code: 'not_found', message: 'not found', hint } }),
    );
    const e = await s.api.getAlertEvent(REF);
    expect(new URL(s.requests[0]?.url ?? '').pathname).toBe(EVENT);
    expect(await s.api.getAlertEvent(REF, e)).toBe(e);
    expect(s.requests[1]?.headers.get('If-None-Match')).toBe('W/"a"');
    await expect(s.api.getAlertEvent(REF)).rejects.toMatchObject({
      kind: 'notFound',
      detail: { hint },
    });
  });

  it('reads a page of the messages, and refuses one that isn’t for the event', async () => {
    const told = { at: 1, startsAt: 1, cause: 'pause', event: 1 };
    const item = { job: 'a', startsAt: 1 };
    const s = api(
      json(200, { event: REF.at, items: [item], nextCursor: 'c' }),
      json(200, { event: REF.at, items: [], toldBefore: told }),
      // An older replica: the instance's last day, whatever the event.
      json(200, { items: [{ job: 'other' }] }),
      json(200, { items: [] }),
    );
    expect(await s.api.listAlertEventMessages(REF, { limit: 20 })).toEqual({
      items: [item],
      nextCursor: 'c',
    });
    expect(await s.api.listAlertEventMessages(REF, { limit: 50, cursor: 'c' })).toEqual({
      items: [],
      toldBefore: told,
    });
    const [first, second] = s.requests.map((r) => new URL(r.url));
    expect(first?.pathname).toBe('/api/dash/v1/alerting/rules/checkout/notifications');
    expect(first?.search).toBe(`?instance=${REF.instance}&event=${String(REF.at)}&limit=20`);
    expect(second?.searchParams.get('cursor')).toBe('c');
    for (let i = 0; i < 2; i += 1) {
      await expect(s.api.listAlertEventMessages(REF, { limit: 20 })).rejects.toMatchObject({
        kind: 'unavailable',
      });
    }
  });

  it('acknowledges the run that is meant', async () => {
    const s = api(json(200, {}), json(409, { error: { code: 'conflict', message: 'x' } }));
    await s.api.setAlertAck(REF, 7, true);
    const url = new URL(s.requests[0]?.url ?? '');
    expect([s.requests[0]?.method, url.pathname, url.search]).toEqual([
      'POST',
      `/api/dash/v1/alerting/rules/checkout/instances/${REF.instance}/ack`,
      '?since=7',
    ]);
    await expect(s.api.setAlertAck(REF, 7, false)).rejects.toMatchObject({ kind: 'conflict' });
    expect(new URL(s.requests[1]?.url ?? '').pathname).toMatch(/\/unack$/);
  });
});

/** `unit:users-api` (#60): what goes over the wire, and the refusal that brings the user as they are now. */
import createClient from 'openapi-fetch';
import { expect, it, vi } from 'vitest';
import type { paths } from '../gen/schema';
import { ApiError } from '../types';
import { UserChangedError } from '../users';
import { HttpUsers } from './users';

function api(status: number, body: unknown, headers = {}) {
  const fetch = vi.fn<(r: Request) => Promise<Response>>(() =>
    Promise.resolve(Response.json(body, { status, headers })),
  );
  return { fetch, users: new HttpUsers(createClient<paths>({ baseUrl: 'http://x.test', fetch })) };
}
const ben = { id: 'u-ben', name: 'Ben', etag: '3' };

it('sends the etag and only what changes', async () => {
  const { fetch, users } = api(200, ben);
  await users.edit('u-ben', '2', { role: 'viewer' });
  const r = fetch.mock.lastCall?.[0];
  expect([r?.method, r?.url, r?.headers.get('If-Match'), await r?.text()]).toEqual([
    'PATCH',
    'http://x.test/api/dash/v1/users/u-ben',
    '"2"',
    '{"role":"viewer"}',
  ]);
  await users.reset('u-ben', '3', 'mine');
  const x = fetch.mock.lastCall?.[0];
  expect([x?.method, x?.url, x?.headers.get('If-Match')]).toEqual([
    'POST',
    'http://x.test/api/dash/v1/users/u-ben/password',
    '"3"',
  ]);
  expect(await x?.text()).toBe('{"password":"mine"}');
  await users.shareBoards('u-ben', '4');
  await users.deleteBoards('u-ben', '5');
  expect(
    fetch.mock.calls.slice(-2).map(([y]) => [y.method, y.url, y.headers.get('If-Match')]),
  ).toEqual([
    ['POST', 'http://x.test/api/dash/v1/users/u-ben/boards/share', '"4"'],
    ['DELETE', 'http://x.test/api/dash/v1/users/u-ben/boards', '"5"'],
  ]);
});

it('a stale etag brings the user as they are now; any other conflict its reason', async () => {
  const error = { code: 'conflict', message: 'x', hint: { reason: 'users.changed' } };
  const stale = api(409, { error, current: ben }).users;
  await expect(stale.reset('u-ben', '1', 'mine')).rejects.toBeInstanceOf(UserChangedError);
  await expect(stale.edit('u-ben', '1', {})).rejects.toMatchObject({ current: ben });
  const last = api(409, { error: { ...error, hint: { reason: 'users.last_admin' } } }).users;
  const e: unknown = await last.edit('u-ben', '1', {}).catch((x: unknown) => x);
  expect(e).toBeInstanceOf(ApiError);
  expect(e).toMatchObject({ kind: 'conflict', detail: { hint: { reason: 'users.last_admin' } } });
});

it('too many wrong passwords bring how long to wait', async () => {
  const error = { code: 'unavailable', message: 'x', hint: { reason: 'sign_in.throttled' } };
  const { users } = api(429, { error }, { 'Retry-After': '900' });
  await expect(users.reset('u-ben', '1', 'mine')).rejects.toMatchObject({
    detail: { hint: { reason: 'sign_in.throttled', retryAfter: '900' } },
  });
});

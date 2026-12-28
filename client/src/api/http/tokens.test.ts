/** `unit:tokens-api` (#60): what goes over the wire, and the refusals that bring an account. */
import createClient from 'openapi-fetch';
import { expect, it, vi } from 'vitest';
import type { paths } from '../gen/schema';
import { AccountConflictError } from '../tokens';
import { HttpTokens } from './tokens';

function api(status: number, body: unknown) {
  const fetch = vi.fn<(r: Request) => Promise<Response>>(() =>
    Promise.resolve(
      status === 204 ? new Response(null, { status }) : Response.json(body, { status }),
    ),
  );
  const tokens = new HttpTokens(createClient<paths>({ baseUrl: 'http://x.test', fetch }));
  const sent = async () => {
    const r = fetch.mock.lastCall?.[0];
    return [r?.method, r?.url.replace('http://x.test/api/dash/v1/', ''), await r?.text()];
  };
  return { fetch, tokens, sent };
}
const account = { id: 's-1', name: 'terraform', etag: '3' };

it('each call has its route and body', async () => {
  const { fetch, tokens, sent } = api(200, account);
  await tokens.editAccount('s-1', '2', { role: 'editor' });
  expect(fetch.mock.lastCall?.[0].headers.get('If-Match')).toBe('"2"');
  expect(await sent()).toEqual(['PATCH', 'service-accounts/s-1', '{"role":"editor"}']);
  await tokens.addAccount('deploy', 'viewer');
  expect(await sent()).toEqual(['POST', 'service-accounts', '{"name":"deploy","role":"viewer"}']);
  const n = { name: 'ci', role: 'viewer', expiresInDays: 30, password: 'mine' } as const;
  await tokens.add('s-1', n);
  expect(await sent()).toEqual(['POST', 'service-accounts/s-1/tokens', JSON.stringify(n)]);
  await tokens.addMine(n);
  expect(await sent()).toEqual(['POST', 'me/tokens', JSON.stringify(n)]);
  await tokens.all();
  expect(await sent()).toEqual(['GET', 'tokens', '']);
  await tokens.mine();
  expect(await sent()).toEqual(['GET', 'me/tokens', '']);
  const gone = api(204, null);
  await expect(gone.tokens.revoke('t-1')).resolves.toBeUndefined();
  expect(await gone.sent()).toEqual(['DELETE', 'tokens/t-1', '']);
  await expect(gone.tokens.revokeMine('t-1')).resolves.toBeUndefined();
  expect(await gone.sent()).toEqual(['DELETE', 'me/tokens/t-1', '']);
});

it.each([
  ['service_accounts.changed', 'changed'],
  ['service_accounts.exists', 'exists'],
])('%s brings the account as it is', async (reason, why) => {
  const error = { code: 'conflict', message: 'x', hint: { reason } };
  const { tokens } = api(409, { error, current: account });
  const e: unknown = await tokens.editAccount('s-1', '1', {}).catch((x: unknown) => x);
  expect(e).toBeInstanceOf(AccountConflictError);
  expect(e).toMatchObject({ why, current: account });
});

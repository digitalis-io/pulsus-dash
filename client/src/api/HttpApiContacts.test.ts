/** The contact point routes over HTTP (#763 §3.2): requests, error classes, and no body in an error. */
import createClient from 'openapi-fetch';
import { describe, expect, it } from 'vitest';
import { point } from '../test/contactsKit';
import type { paths } from './gen/schema';
import { HttpApi } from './HttpApi';
import {
  ContactConflictError,
  ContactUsedByError,
  PolicyConflictError,
  type ContactPointBody,
} from './types';

const BODY = {
  name: 'P',
  integrations: [
    { uid: 's1', kind: 'slack', disabled: false, settings: { url: { value: 'sk-canary' } } },
  ],
} as unknown as ContactPointBody;

const err = (code: string, extra: Record<string, unknown> = {}) => ({
  error: { code, message: 'the message', ...extra },
});

function api(status: number, body: unknown): { api: HttpApi; requests: Request[] } {
  const requests: Request[] = [];
  const client = createClient<paths>({
    baseUrl: 'http://localhost',
    fetch: (req: Request) => {
      requests.push(req.clone());
      if (status === 0) return Promise.reject(new TypeError('failed to fetch'));
      return Promise.resolve(
        new Response(status === 204 ? null : JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    },
  });
  return { api: new HttpApi(client), requests };
}

async function rejection(p: Promise<unknown>): Promise<Error & Record<string, unknown>> {
  try {
    await p;
  } catch (e) {
    return e as Error & Record<string, unknown>;
  }
  throw new Error('the promise resolved');
}

describe('contact errors (#763 §3.2)', () => {
  it.each([
    [400, err('invalid'), 'invalid', undefined],
    [403, err('forbidden'), 'forbidden', undefined],
    [404, err('not_found'), 'notFound', undefined],
    [409, err('conflict', { hint: { reason: 'default_taken' } }), 'conflict', 'default_taken'],
    [413, err('invalid'), 'invalid', undefined],
    [500, err('internal'), 'internal', undefined],
    [
      503,
      err('unavailable', { hint: { reason: 'secret_store_unconfigured' } }),
      'unavailable',
      'secret_store_unconfigured',
    ],
    [0, null, 'network', undefined],
  ])('%d', async (status, body, kind, reason) => {
    const e = await rejection(api(status, body).api.saveContactPoint('p', '7', BODY));
    expect(e['kind']).toBe(kind);
    expect((e['detail'] as { hint?: Record<string, unknown> }).hint?.['reason']).toBe(reason);
    expect(`${e.message} ${e.stack ?? ''} ${JSON.stringify(e)}`).not.toContain('sk-canary');
  });

  it('keeps the fields of a 422', async () => {
    const fields = [{ pointer: '/name', message_key: 'contact.name.invalid' }];
    const e = await rejection(api(422, err('invalid', { fields })).api.createContactPoint(BODY));
    expect(e).toMatchObject({
      kind: 'invalid',
      fields: [{ pointer: '/name', messageKey: 'contact.name.invalid' }],
    });
    expect(JSON.stringify(e)).not.toContain('sk-canary');
  });

  it('carries the current contact point of a conflict and the used-by of a refused delete', async () => {
    const current = point({ version: 8, etag: '8' });
    const c = await rejection(
      api(409, { ...err('conflict'), current }).api.saveContactPoint('p', '7', BODY),
    );
    expect(c).toBeInstanceOf(ContactConflictError);
    expect(c['current']).toEqual(current);
    const usedBy = { contactPoint: 'p', routes: [], digest: 'sha256:0' };
    for (const [status, code] of [
      [403, 'org_wide_required'],
      [409, 'used_by_changed'],
      [428, 'confirm_required'],
    ] as const) {
      const u = await rejection(
        api(status, { error: { code, message: 'm' }, usedBy }).api.deleteContactPoint('p', '7'),
      );
      expect(u).toBeInstanceOf(ContactUsedByError);
      expect(u).toMatchObject({ reason: code, usedBy });
    }
  });

  it('asks what a delete goes by, or what uses it now (#771)', async () => {
    const read = api(200, { contactPoint: 'p', routes: [] });
    await read.api.contactPointUsedBy('p');
    await read.api.contactPointUsedBy('p', undefined, 'delete');
    expect(read.requests.map((r) => new URL(r.url).searchParams.get('for'))).toEqual([
      null,
      'delete',
    ]);
  });

  it('sends the ETag, the digest and the integration', async () => {
    const del = api(204, null);
    await del.api.deleteContactPoint('p', '7', 'sha256:ab');
    expect(del.requests[0]?.headers.get('If-Match')).toBe('"7"');
    expect(new URL(del.requests[0]?.url ?? '').searchParams.get('confirm')).toBe('sha256:ab');
    const test = api(200, { outcome: 'success' });
    await test.api.testIntegration('p', 's1');
    expect(new URL(test.requests[0]?.url ?? '').pathname).toMatch(
      /contact-points\/p\/integrations\/s1\/test$/,
    );
  });
});

describe('routing over HTTP (#764 §3)', () => {
  const policy = {
    policy: { routes: [] },
    version: 9,
    etag: '9',
    routedVersion: 8,
    builtIn: false,
  };

  it('saves as written, over the version shown', async () => {
    const s = api(200, { policy, changed: true });
    const tree = { routes: [{ matchers: [] }] };
    expect((await s.api.savePolicy('8', tree)).policy.version).toBe(9);
    const [req] = s.requests;
    expect(req?.method).toBe('PUT');
    expect(req?.url).toContain('/alerting/notification-policy?newRoutes=asWritten');
    expect(req?.headers.get('If-Match')).toBe('"8"');
    expect(await req?.json()).toEqual(tree);
  });

  it('a stale save has the policy as it is now', async () => {
    const e = await rejection(
      api(409, { ...err('conflict'), current: policy }).api.savePolicy('8', {}),
    );
    expect(e).toBeInstanceOf(PolicyConflictError);
    expect(e['current']).toEqual(policy);
  });

  it('a refused draft has its fields', async () => {
    const fields = [
      { pointer: '/policy/routes/0/receiver', message_key: 'policy.receiver.unknown' },
    ];
    const s = api(400, err('invalid', { fields }));
    const e = await rejection(s.api.routingDestinations({ policy: {} }));
    expect(e).toMatchObject({
      kind: 'invalid',
      fields: [{ pointer: '/policy/routes/0/receiver', messageKey: 'policy.receiver.unknown' }],
    });
  });

  it('imports by a dry run, and keeps the lines of a refusal (#764 part B)', async () => {
    const s = api(200, { dryRun: true, version: 9 });
    expect(await s.api.importPolicy('route: {}').catch(() => null)).toMatchObject({ version: 9 });
    const [req] = s.requests;
    expect(req?.method).toBe('POST');
    expect(req?.url).toContain('/alerting/notification-policy/import?dryRun=true');
    expect(req?.headers.get('Content-Type')).toBe('application/yaml');
    expect(await req?.text()).toBe('route: {}');
    const fields = [{ pointer: '', message_key: 'policy.import.yaml', line: 3 }];
    const e = await rejection(api(400, err('invalid', { fields })).api.importPolicy('{'));
    expect(e).toMatchObject({
      kind: 'invalid',
      fields: [{ pointer: '', messageKey: 'policy.import.yaml', line: 3 }],
    });
  });

  it('exports the policy stored as text', async () => {
    const client = createClient<paths>({
      baseUrl: 'http://localhost',
      fetch: () =>
        Promise.resolve(
          new Response('route: {}\n', { headers: { 'Content-Type': 'application/yaml' } }),
        ),
    });
    expect(await new HttpApi(client).exportPolicy().catch(() => null)).toBe('route: {}\n');
  });

  it('moves a role from the holder shown, and names the new one when it changed', async () => {
    const s = api(200, { contactPoint: point({ version: 8 }), changed: true });
    const r = await s.api.moveRole('payments', 'default', 'ops').catch(() => null);
    expect(r).toMatchObject({ changed: true, contactPoint: { version: 8 } });
    const [req] = s.requests;
    expect(req?.url).toContain('/contact-points/payments/roles/default');
    expect(await req?.json()).toEqual({ from: 'ops' });
    const hint = { reason: 'holder_changed', holder: { uid: 'x', name: 'X' } };
    const e = await rejection(
      api(409, err('conflict', { hint })).api.moveRole('payments', 'default', 'ops'),
    );
    expect(e).toMatchObject({ kind: 'conflict', detail: { hint } });
  });
});

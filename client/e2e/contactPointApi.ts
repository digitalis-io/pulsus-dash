/** Contact points of the http-mode BFF for the specs of #763, and the fake's hooks they post to. */
import { expect, type APIRequestContext } from '@playwright/test';
import { FAKE } from './fake.ts';

export const CP_API = '/api/dash/v1/alerting/contact-points';
export const POLICY_API = '/api/dash/v1/alerting/notification-policy';

export interface WirePoint {
  uid: string;
  name: string;
  isDefault: boolean;
  version: number;
  etag: string;
  integrations: { uid: string; kind: string; settings: Record<string, unknown> }[];
}

export const randomId = (): string => crypto.randomUUID().slice(0, 8);

/** A fake receiver's URL: IPv4, as the egress exception of `serve.sh` covers no IPv6 loopback. */
export const hookPath = (status: number, id: string): string =>
  `/__fake/hook/${String(status)}/${id}`;
export const hookUrl = (status: number, id: string): string =>
  `http://127.0.0.1:4190${hookPath(status, id)}`;

/** The fake's Jira site whose project requires `field`: its URL, and where it takes a new ticket. */
export const jiraPath = (field: string, id: string): string =>
  `/__fake/jira/${field}/${id}/rest/api/2/issue`;
export const jiraUrl = (field: string, id: string): string =>
  `http://127.0.0.1:4190/__fake/jira/${field}/${id}`;

/** What the fake received at `path`; `test` marks a test message. */
export async function posts(
  request: APIRequestContext,
  path: string,
): Promise<{ path: string; test?: boolean }[]> {
  const all = (await (await request.get(`${FAKE}/__fake/requests`)).json()) as {
    path: string;
    test?: boolean;
  }[];
  return all.filter((r) => r.path === path);
}

/** The test messages the fake received at `path`. */
export async function testPosts(request: APIRequestContext, path: string): Promise<number> {
  return (await posts(request, path)).filter((r) => r.test === true).length;
}

export async function getPoint(request: APIRequestContext, uid: string): Promise<WirePoint> {
  const r = await request.get(`${CP_API}/${uid}`);
  expect(r.status()).toBe(200);
  return (await r.json()) as WirePoint;
}

export async function createPoint(
  request: APIRequestContext,
  data: Record<string, unknown>,
): Promise<WirePoint> {
  const r = await request.post(CP_API, { data });
  expect(r.status(), await r.text()).toBe(201);
  return (await r.json()) as WirePoint;
}

/** Deletes a contact point, if it is there, whatever its role. */
export async function removePoint(request: APIRequestContext, uid: string): Promise<void> {
  const r = await request.get(`${CP_API}/${uid}`);
  if (r.status() !== 200) return;
  const { etag } = (await r.json()) as WirePoint;
  const used = await request.get(`${CP_API}/${uid}/used-by`);
  const { digest } = (await used.json()) as { digest: string };
  await request.delete(`${CP_API}/${uid}?confirm=${encodeURIComponent(digest)}`, {
    headers: { 'If-Match': `"${etag}"` },
  });
}

/** Removes the organisation's default contact point, if there is one. */
export async function clearDefault(request: APIRequestContext): Promise<void> {
  const list = (await (await request.get(CP_API)).json()) as { items: WirePoint[] };
  for (const p of list.items) if (p.isDefault) await removePoint(request, p.uid);
}

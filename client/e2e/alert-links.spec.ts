/**
 * `e2e:alert-links` (#795; ALR-065, T16-036): the links of alert messages, followed in a browser
 * that has never opened the app. The push and the Slack message are rendered by the http-mode
 * BFF's own delivery code (the notification preview of a saved rule), so their links are the ones
 * that are sent: the push's through the server's `/a/…` redirect, the full link as it is. Each opens
 * the rule at the alert's time range. A test push opens the rule list, and a link to a deleted rule
 * says so. Chromium only (`chromiumOnly`).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { deleteRules, RULES_API, type WireRule } from './alertAuthoring.ts';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createPoint, hookUrl, randomId, removePoint } from './contactPointApi.ts';
import { searchOf, timeTrigger, waitReady } from './helpers.ts';

const MIN = 60_000;
/** The alert started three hours ago, on a whole minute: its window is not the last hour. */
const START = Math.floor(Date.now() / MIN) * MIN - 180 * MIN;
const iso = (ms: number): string => new Date(ms).toISOString();

interface Preview {
  targets: {
    integrations: {
      kind: string;
      payload: { raw: string; view?: { url: string } } | null;
    }[];
  }[];
}

async function createRule(request: APIRequestContext, title: string): Promise<string> {
  const r = await request.post(RULES_API, {
    data: {
      spec: {
        title,
        ownerTeam: 'payments',
        kind: 'threshold',
        queries: [{ ref: 'A', lang: 'promql', text: 'up' }],
        condition: { type: 'threshold', ref: 'A', op: 'above', value: 1000 },
        interval: '1m',
        for: '5m',
        severity: 'SEV2',
      },
    },
  });
  expect(r.status(), await r.text()).toBe(201);
  return ((await r.json()) as WireRule).uid;
}

/** A push subscription that is never sent to: a fresh P-256 key and secret. */
async function subscription(id: string) {
  const b64 = (b: ArrayBuffer | Uint8Array<ArrayBuffer>) =>
    Buffer.from(b as Uint8Array).toString('base64url');
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  return {
    endpoint: { value: hookUrl(201, id) },
    keys: {
      p256dh: { value: b64(await crypto.subtle.exportKey('raw', pair.publicKey)) },
      auth: { value: b64(crypto.getRandomValues(new Uint8Array(16))) },
    },
  };
}

/** The links of the push and of the Slack message about `rule`, as the server renders them. */
async function rendered(
  request: APIRequestContext,
  rule: string,
  contactPoint: string,
): Promise<{ push: string; slack: string }> {
  const r = await request.post('/api/dash/v1/alerting/preview', {
    data: {
      rule: { uid: rule },
      firing: { backtest: { labels: { service: 'checkout' }, startMs: START } },
      contactPoint,
    },
  });
  expect(r.status(), await r.text()).toBe(200);
  const outs = ((await r.json()) as Preview).targets.flatMap((t) => t.integrations);
  const payload = (kind: string) => outs.find((o) => o.kind === kind)?.payload;
  const text = (payload('slack')?.raw ?? '').replaceAll('\\u0026', '&').replaceAll('&amp;', '&');
  return {
    push: payload('push')?.view?.url ?? '',
    slack: /http:\/\/localhost:4174\/[^\s"|>\\]*/.exec(text)?.[0] ?? '',
  };
}

async function opensRule(page: Page, link: string, rule: string, title: string): Promise<void> {
  await page.goto(link);
  await waitReady(page, '/t/');
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(`/t/demo/alerts/rules/${rule}`);
  expect(searchOf(page)['from']).toBe(iso(START - 60 * MIN));
  await expect(timeTrigger(page)).not.toHaveText(/^Last/);
}

test.describe('e2e:alert-links (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  let rules: string[] = [];
  let points: string[] = [];
  test.afterEach(async ({ request }) => {
    await deleteRules(request, rules);
    for (const p of points) await removePoint(request, p);
    rules = [];
    points = [];
  });

  test('a push and a full link open the rule at the alert’s time range; once deleted they say so', async ({
    page,
    request,
  }) => {
    const id = randomId();
    const title = `Checkout links ${id}`;
    const rule = await createRule(request, title);
    rules.push(rule);
    const point = await createPoint(request, {
      name: `Links ${id}`,
      integrations: [
        { uid: 'p1', kind: 'push', settings: { subscription: await subscription(id) } },
        { uid: 's1', kind: 'slack', settings: { url: { value: hookUrl(200, id) } } },
      ],
    });
    points.push(point.uid);
    const links = await rendered(request, rule, point.uid);
    expect(links.push).toContain(`/a/${rule}/`);
    expect(links.slack).toContain(`/alerting/rules/${rule}?fp=`);

    await opensRule(page, links.push, rule, title);
    // The push's window ends 15 minutes after it was rendered, not "now".
    expect(Date.parse(searchOf(page)['to'] ?? '')).toBeGreaterThan(START);
    await opensRule(page, links.slack, rule, title);
    expect(searchOf(page)['to']).toBe('now');

    await deleteRules(request, rules);
    for (const link of [links.push, links.slack]) {
      await page.goto(link);
      await expect(page.getByText('This alert rule can’t be opened')).toBeVisible();
      await expect(page.locator('body')).not.toContainText(title);
      await page.getByRole('link', { name: 'All alert rules' }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Rules' })).toBeVisible();
    }
  });

  test('a test push opens the rule list', async ({ page }) => {
    const fx = JSON.parse(
      readFileSync(
        join(process.cwd(), '..', 'wire', 'fixtures', 'alert-message-links', 'links.json'),
        'utf8',
      ),
    ) as { messages: { kind: string; message: string; links: string[] }[] };
    const sent = fx.messages.find((m) => m.kind === 'push' && m.message === 'test')?.links ?? [];
    expect(sent).toHaveLength(1);
    await page.goto(sent[0] ?? '');
    await expect(page.getByRole('heading', { level: 1, name: 'Rules' })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/t/demo/alerts/rules');
  });
});

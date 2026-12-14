/**
 * `e2e:rule-notification-preview` (#709 §5; ALR-013, ALR-099): the rule editor's notification
 * preview against the http-mode BFF (with its KEK), its Postgres and the PulsusDB fake. A Slack and
 * email contact point and a standalone rule of the team payments; Preview notification renders a
 * backtested firing for that contact point: the Slack card's title is the rendered body's text,
 * the email card shows its Subject, To and HTML table, and the drawer passes axe. Chromium only
 * (`chromiumOnly`).
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';
const WINDOW = `from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;
const RULES_API = '/api/dash/v1/alerting/rules';
const CP_API = '/api/dash/v1/alerting/contact-points';

interface WireRule {
  uid: string;
  etag: string;
}

async function remove(request: APIRequestContext, path: string): Promise<void> {
  const r = await request.get(path);
  if (r.status() !== 200) return;
  const etag = r.headers()['etag'] ?? `"${((await r.json()) as WireRule).etag}"`;
  await request.delete(path, { headers: { 'If-Match': etag } });
}

test.describe('e2e:rule-notification-preview (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let rule: string | null = null;
  let cp: string | null = null;
  test.afterEach(async ({ request }) => {
    if (rule !== null) await remove(request, `${RULES_API}/${rule}`);
    if (cp !== null) await remove(request, `${CP_API}/${cp}`);
    rule = null;
    cp = null;
  });

  test('a backtested firing renders for Slack and email', async ({ page, request }) => {
    test.setTimeout(180_000);
    const id = crypto.randomUUID().slice(0, 8);
    cp = `payments-${id}`;
    const created = await request.post(CP_API, {
      data: {
        uid: cp,
        name: `Payments ${id}`,
        integrations: [
          {
            uid: 's1',
            kind: 'slack',
            settings: { url: { value: 'https://hooks.slack.com/services/T0/B0/x' } },
          },
          {
            uid: 'e1',
            kind: 'email',
            settings: {
              host: 'smtp.example.test',
              from: 'alerts@example.test',
              to: ['oncall@example.test'],
            },
          },
        ],
      },
    });
    expect(created.status(), await created.text()).toBe(201);
    const spec = {
      title: `checkout 5xx ${id}`,
      ownerTeam: 'payments',
      kind: 'threshold',
      severity: 'SEV2',
      interval: '1m',
      for: '0',
      labels: { team: 'payments' },
      queries: [{ ref: 'A', lang: 'promql', text: 'queries_select_rate' }],
      condition: { type: 'threshold', ref: 'A', op: 'above', value: -1 },
    };
    const r = await request.post(RULES_API, { data: { spec } });
    expect(r.status(), await r.text()).toBe(201);
    rule = ((await r.json()) as WireRule).uid;

    await page.goto(`/t/demo/alerts/rules/${rule}?${WINDOW}`);
    await expect(page.locator('[data-backtest-figures]')).toHaveAttribute('data-fresh', 'current', {
      timeout: 60_000,
    });
    await page.getByRole('button', { name: 'Preview notification' }).click();
    const drawer = page.getByRole('dialog', { name: 'Notification preview' });
    await expect(drawer).toBeVisible();
    const answer = page.waitForResponse(
      (res) =>
        res.url().endsWith('/api/dash/v1/alerting/preview') &&
        res.request().method() === 'POST' &&
        (res.request().postData() ?? '').includes(`"contactPoint":"${cp}"`),
    );
    await drawer.getByRole('button', { name: /Send to/ }).click();
    await page.getByRole('option', { name: `Payments ${id}` }).click();
    const body = (await (await answer).json()) as {
      targets: { integrations: { uid: string; payload: { raw: string } | null }[] }[];
    };
    const slack = body.targets[0]?.integrations.find((i) => i.uid === 's1');
    const text = (JSON.parse(slack?.payload?.raw ?? '{}') as { text?: string }).text ?? '';
    expect(text).toContain(`checkout 5xx ${id}`);
    const slackCard = drawer.locator(`[data-preview-card="${cp}/s1"]`);
    await expect(slackCard.locator('[data-slack-title]')).toHaveText(
      text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'),
    );
    const emailCard = drawer.locator(`[data-preview-card="${cp}/e1"]`);
    await expect(emailCard.locator('[data-email-subject]')).toHaveText(text);
    await expect(emailCard.locator('[data-email-to]')).toHaveText('oncall@example.test');
    await expect(emailCard.locator('[data-email-html] table').first()).toBeVisible();

    const a = await new AxeBuilder({ page })
      .include('[data-notification-preview]')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    const bad = a.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
    expect(bad).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Preview notification' })).toBeFocused();
  });
});

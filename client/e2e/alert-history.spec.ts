/**
 * `e2e:alert-history` (#792 §5; ALR-105): Alerts › History. Against the http-mode BFF, a real alert
 * appears within 10 s of its commit and then its end, by its cause; a reload keeps the filters.
 * Against the stub, Back restores the scroll and the row, and the page fits at both widths in both
 * themes. Chromium only.
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { deleteRules, RULES_API, type WireRule } from './alertAuthoring.ts';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { randomId } from './contactPointApi.ts';
import { open, openPicker } from './helpers.ts';

const HISTORY = '/t/demo/alerts/history';
const EVENTS = '/api/dash/v1/alerting/events';

interface WireEvent {
  start: number;
  end?: number;
  endedBy?: string;
}
const eventsOf = async (request: APIRequestContext, uid: string): Promise<WireEvent[]> => {
  const from = Date.now() - 3_600_000;
  const r = await request.get(`${EVENTS}?from=${String(from)}&rule=${uid}`);
  expect(r.status(), await r.text()).toBe(200);
  return ((await r.json()) as { items: WireEvent[] }).items;
};
const rows = (page: Page) =>
  page.getByRole('grid', { name: 'Alert history' }).locator('[data-event]');

test.describe('e2e:alert-history (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });
  let rules: string[] = [];
  test.afterEach(async ({ request }) => {
    await deleteRules(request, rules);
    rules = [];
  });

  test('a real alert appears by itself, and then its end', async ({ page, request }) => {
    test.setTimeout(240_000);
    const team = `t${randomId()}`;
    const r = await request.post(`${RULES_API}?paused=true`, {
      data: {
        spec: {
          title: `History ${team}`,
          ownerTeam: 'e2e',
          kind: 'threshold',
          queries: [{ ref: 'A', lang: 'promql', text: 'burn_requests_rate' }],
          condition: { type: 'threshold', ref: 'A', op: 'above', value: 0 },
          interval: '30s',
          for: '0',
          severity: 'SEV1',
          noData: 'alert',
          labels: { team },
        },
      },
    });
    expect(r.status(), await r.text()).toBe(201);
    const made = (await r.json()) as WireRule;
    rules.push(made.uid);

    await page.goto(`${HISTORY}?q=${team}`);
    await expect(page.getByText(/^No alerts|^No alert/).first()).toBeVisible({ timeout: 15_000 });
    const act = async (what: 'pause' | 'resume'): Promise<void> => {
      const { etag } = (await (await request.get(`${RULES_API}/${made.uid}`)).json()) as WireRule;
      const a = await request.post(`${RULES_API}/${made.uid}/${what}`, {
        headers: { 'If-Match': `"${etag}"` },
      });
      expect(a.status(), await a.text()).toBe(200);
    };
    await act('resume');
    await expect
      .poll(async () => (await eventsOf(request, made.uid)).length, {
        timeout: 120_000,
        intervals: [500],
      })
      .toBeGreaterThan(0);
    const row = rows(page).first();
    await expect(row).toContainText(`History ${team}`, { timeout: 10_000 });
    await expect(row.locator('[data-state]')).toContainText(/Firing|No data|Error/);

    await act('pause');
    await expect
      .poll(async () => (await eventsOf(request, made.uid))[0]?.endedBy, {
        timeout: 120_000,
        intervals: [500],
      })
      .toBe('paused');
    await expect(row).toContainText('Rule paused', { timeout: 10_000 });
    await expect(row).not.toContainText('Resolved');

    // Today, picked in the calendar, ends at the next midnight: the range is open until then.
    const picker = await openPicker(page);
    const today = picker.getByRole('button', { name: /^Today/ });
    await today.click();
    await today.click();
    const answer = page.waitForResponse((a) => {
      const url = new URL(a.url());
      return url.pathname === EVENTS && Number(url.searchParams.get('from')) % 60_000 === 0;
    });
    await picker.getByRole('button', { name: 'Apply' }).click();
    expect((await answer).status()).toBe(200);
    await expect(page).toHaveURL(/to=20\d\d-/);
    await expect(row).toContainText('Rule paused', { timeout: 10_000 });
    await expect(page.getByRole('alert')).toHaveCount(0);

    await page.reload();
    await expect(rows(page).first()).toContainText(`History ${team}`);
    await expect(page.getByRole('searchbox', { name: 'Search alerts' })).toHaveValue(team);
    // The row leads to the alert's own page.
    await rows(page).first().getByRole('link').click();
    await expect(page).toHaveURL(
      new RegExp(`/alerts/history/${made.uid}/[0-9a-f]{32}/\\d+\\?from=20`),
    );
  });
});

test.describe('e2e:alert-history (stub)', () => {
  test('Back brings the scroll and the focused row again', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 420 });
    await open(page, `${HISTORY}?from=now-6h&to=now&refresh=off`);
    const last = rows(page).last();
    await last.scrollIntoViewIfNeeded();
    await rows(page).nth(5).focus();
    await page.evaluate(() => {
      window.scrollTo(0, 230);
    });
    const at = await page.evaluate(() => window.scrollY);
    expect(at).toBeGreaterThan(100);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/alerts\/history\/[^/]+\//);
    await page.goBack();
    await expect(rows(page).nth(5)).toBeFocused();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(at);
  });

  for (const theme of ['dark', 'light'] as const) {
    for (const width of [1440, 600]) {
      test(`fits at ${String(width)} px, ${theme}`, async ({ page }) => {
        await page.addInitScript((t) => {
          localStorage.setItem('pulsus-dash.theme', t);
        }, theme);
        await page.setViewportSize({ width, height: 900 });
        await open(page, `${HISTORY}?from=now-6h&to=now&refresh=off`);
        await expect(rows(page)).toHaveCount(10);
        const wide = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(wide).toBeLessThanOrEqual(0);
        // Every state has its text, and the filters are in reach.
        await expect(page.getByText('Rule deleted')).toBeVisible();
        const filters = page.getByRole('button', { name: /^Filters/ });
        if (width < 720) {
          await filters.click();
          await expect(page.getByRole('button', { name: /Severity/ })).toBeVisible();
        } else {
          await expect(filters).toHaveCount(0);
          await expect(page.getByRole('radio', { name: 'Interrupted' })).toBeVisible();
        }
      });
    }
  }
});

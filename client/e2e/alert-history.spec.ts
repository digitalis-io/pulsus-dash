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

  /** More of them than the window has room for, or the page doesn't scroll. */
  const LIVE = `${HISTORY}?from=now-6h&to=now&refresh=off`;
  const head = (page: Page) => page.locator('main section > div').first();

  test('a focused row goes under the head of the list', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 420 });
    await open(page, LIVE);
    const row = rows(page).nth(2);
    await row.focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowUp');
    await expect(row).toBeFocused();
    // Its middle where the head's is.
    await row.evaluate((r) => {
      const at = document.querySelector('header')?.getBoundingClientRect().bottom ?? 0;
      const { top } = r.getBoundingClientRect();
      window.scrollBy(0, top - at);
    });
    const own = await head(page).evaluate((h) => {
      const r = h.getBoundingClientRect();
      const at = [0.02, 0.2, 0.5, 0.8, 0.98].map((x) => r.left + r.width * x);
      return at.map((x) => h.contains(document.elementFromPoint(x, r.top + r.height / 2)));
    });
    expect(own).toEqual([true, true, true, true, true]);
  });

  for (const width of [320, 390, 1440]) {
    test(`new alerts move no row at ${String(width)} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 420 });
      await open(page, LIVE);
      const row = rows(page).nth(2);
      await row.focus();
      const before = await head(page).boundingBox();
      const top = (await row.boundingBox())?.y;
      await page.evaluate(() => {
        localStorage.setItem('pulsus-dash.stub.newAlerts', '12');
      });
      const news = page.getByRole('status').filter({ hasText: '12 new alerts' });
      await expect(news).toBeVisible({ timeout: 15_000 });
      expect((await head(page).boundingBox())?.height).toBe(before?.height);
      expect((await row.boundingBox())?.y).toBe(top);
      await expect(head(page).getByText(/^●? ?\d+ firing now$/)).toBeVisible();
      // A row that the arrows reach from below is whole under the head.
      for (let i = 0; i < 7; i += 1) await page.keyboard.press('ArrowDown');
      for (let i = 0; i < 6; i += 1) await page.keyboard.press('ArrowUp');
      const under = await head(page).evaluate((h) => h.getBoundingClientRect().bottom);
      const box = await page.locator('[data-event]:focus').boundingBox();
      expect(box?.y).toBeGreaterThanOrEqual(under);
      await news.getByRole('button', { name: 'Show' }).click();
      await expect(rows(page)).toHaveCount(22);
    });
  }

  test('the head stays in sight also where the browser has no scroll-state', async ({ page }) => {
    // Such a browser doesn't know the value.
    await page.route('**/*.css', async (route) => {
      const r = await route.fetch();
      await route.fulfill({
        response: r,
        body: (await r.text()).replaceAll('scroll-state', 'not-known'),
      });
    });
    await page.setViewportSize({ width: 1440, height: 420 });
    await open(page, LIVE);
    await expect(rows(page)).toHaveCount(10);
    await page.evaluate(() => {
      window.scrollTo(0, 230);
    });
    const [top, bar] = await head(page).evaluate((h) => [
      h.getBoundingClientRect().top,
      document.querySelector('header')?.getBoundingClientRect().bottom,
    ]);
    expect(top).toBe(bar);
  });

  for (const width of [320, 390, 1440]) {
    test(`a long filter is whole at ${String(width)} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      for (const long of [
        'service=payments-checkout-gateway-eu-west-1-production',
        'label_app_kubernetes_io_managed_by_controller=argocd',
        'label_app_kubernetes_io_managed_by_controller=argocd-production',
      ]) {
        await open(page, `${LIVE}&label=${encodeURIComponent(long)}`);
        const chip = page.getByRole('button', { name: `Remove filter ${long}` }).locator('..');
        await expect(chip).toHaveAttribute('title', long);
        const cut = await chip.evaluate((c) => {
          const end = c.querySelector('button')?.getBoundingClientRect().left ?? 0;
          return [...c.querySelectorAll('span')]
            .filter((e) => e.textContent !== '')
            .filter((e) => {
              const r = e.getBoundingClientRect();
              return e.scrollWidth > e.clientWidth + 1 || r.width < 20 || r.right > end + 1;
            })
            .map((e) => e.textContent);
        });
        expect(cut, long).toEqual([]);
        // Not a column of single letters.
        expect((await chip.boundingBox())?.height).toBeLessThan(90);
      }
    });
  }

  test('with the focus on Show them, Show of new alerts is in the strip and takes the first press', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem('pulsus-dash.sidebar', 'expanded');
    });
    await page.setViewportSize({ width: 480, height: 600 });
    await open(page, LIVE);
    await page.getByRole('button', { name: 'Show them' }).focus();
    await page.evaluate(() => {
      localStorage.setItem('pulsus-dash.stub.newAlerts', '12');
      window.scrollTo(0, 60);
    });
    const show = head(page).getByRole('button', { name: 'Show', exact: true });
    await expect(show).toBeVisible({ timeout: 15_000 });
    const strip = await head(page).boundingBox();
    const box = await show.boundingBox();
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(
      (strip?.x ?? 0) + (strip?.width ?? 0),
    );
    await show.click();
    await expect(rows(page)).toHaveCount(22);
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

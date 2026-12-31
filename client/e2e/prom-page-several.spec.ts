/**
 * `e2e:prom-page-several` (F5, C3, SRF-030): several queries in one chart on the PromQL page, a day earlier beside them and a
 * line at a limit, with nothing typed; nothing moves when the pointer comes to a row; on a phone too.
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { open } from './helpers.ts';

const PAGE = '/t/demo/query/promql?from=now-1h&to=now&refresh=off';
const card = (page: Page, kind: string) => page.locator(`[data-tray="${kind}"]`);
const metric = (page: Page, name: string) => card(page, 'metric').locator(`[data-key="${name}"]`);
const all = (page: Page) => new URL(page.url()).searchParams.getAll('q');
const param = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);
const names = (page: Page) =>
  page.locator('[data-prom-result] tbody tr td:first-child').allTextContents();
const drawn = (page: Page) => page.locator('[data-chart-frame][data-frame-ready="true"]');
const A = 'http_requests_in_flight';
const B = 'payments_pool_waiting';

test.describe('e2e:prom-page-several', () => {
  test('two metrics, a day earlier and a limit by the mouse alone, and back again', async ({
    page,
  }) => {
    await open(page, `${PAGE}&q=${encodeURIComponent(`max(${A})`)}`);
    await expect(drawn(page)).toBeVisible();
    // The box comes over the row: its name and its chart stay where they are.
    const place = async () => ({
      name: await metric(page, B).locator('[data-tip]').first().boundingBox(),
      chart: await metric(page, B).locator('[data-mini]').boundingBox(),
    });
    await card(page, 'metric').locator('[data-tray-search]').fill('payments pool');
    await expect(metric(page, B)).toBeVisible();
    const before = await place();
    await metric(page, B).hover();
    await expect(metric(page, B).locator('[data-tick]')).toBeVisible();
    expect(await place()).toEqual(before);
    await metric(page, B).locator('[data-tick]').click();
    await expect.poll(() => all(page)).toEqual([`max(${A})`, `max(${B})`]);
    await expect(page.locator('[data-in-hand]')).toHaveText('B');
    const letters = async () => [...new Set((await names(page)).map((n) => n.slice(0, 4)))].sort();
    await expect.poll(letters).toEqual(['A · ', 'B · ']);

    // The lists go to the other one, and a function to it alone.
    await page.getByRole('button', { name: /^Query A: / }).click();
    await expect(page.locator('[data-in-hand]')).toHaveText('A');
    await expect(page.locator('.cm-content')).toHaveText(`max(${A})`);
    await card(page, 'function')
      .getByRole('button', { name: /^min, / })
      .click();
    await expect.poll(() => all(page)).toEqual([`min(${A})`, `max(${B})`]);

    await card(page, 'function').locator('[data-tray-search]').fill('yesterday');
    await card(page, 'function')
      .getByRole('button', { name: /^earlier, / })
      .click();
    await expect.poll(() => param(page, 'cmp')).toBe('1d');
    await card(page, 'function').locator('[data-tray-search]').fill('limit');
    await card(page, 'function')
      .getByRole('button', { name: /^limit, / })
      .click();
    await expect.poll(() => param(page, 'line')).not.toBeNull();

    // A link has all of it.
    await page.reload();
    await expect(drawn(page)).toBeVisible();
    await expect(page.locator('[data-query="B"]')).toBeVisible();
    await expect(page.locator('[data-step="earlier"]')).toBeVisible();
    await expect(page.locator('[data-step="limit"]')).toBeVisible();

    await page.goBack();
    await expect.poll(() => param(page, 'line')).toBeNull();
    await page.getByRole('button', { name: 'Take query B out', exact: true }).click();
    await expect.poll(() => all(page)).toEqual([`min(${A})`]);
    await expect(page.locator('[data-in-hand]')).toHaveCount(0);
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect.poll(() => all(page)).toHaveLength(2);

    // A new one is empty, and gets what is chosen next; the one before is hidden without being lost.
    await page.getByRole('button', { name: 'Add query' }).click();
    await expect(page.locator('[data-in-hand]')).toHaveText('C');
    await expect(drawn(page)).toBeVisible();
    await card(page, 'metric').locator('[data-tray-search]').fill('payments pool');
    await metric(page, B).locator('[data-main]').click();
    await expect.poll(() => all(page)[2]).toBe(B);
    await page.getByRole('button', { name: 'Hide query A' }).click();
    await expect.poll(async () => (await names(page)).some((n) => n.startsWith('A'))).toBe(false);
    await expect.poll(async () => (await names(page)).some((n) => n.startsWith('C'))).toBe(true);
  });

  test('by keys: Space adds, Enter on a query takes it, with the focus in its text', async ({
    page,
  }) => {
    await open(page, `${PAGE}&q=${A}`);
    await expect(drawn(page)).toBeVisible();
    await card(page, 'metric').locator('[data-tray-search]').fill('payments pool');
    await expect(metric(page, B)).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await expect(metric(page, A).locator('[data-main]')).toBeFocused();
    for (let i = 0; i < 9; i++) {
      if (
        await metric(page, B)
          .locator('[data-main]')
          .evaluate((e) => e === document.activeElement)
      )
        break;
      await page.keyboard.press('ArrowDown');
    }
    await page.keyboard.press(' ');
    await expect.poll(() => all(page)).toEqual([A, B]);
    await expect(metric(page, B).locator('[data-main]')).toBeFocused();
    await page.getByRole('button', { name: /^Query A: / }).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-in-hand]')).toHaveText('A');
    await expect(page.locator('.cm-content')).toBeFocused();
    // From the text too, whose own keys would copy its line.
    await page.keyboard.press('Alt+Shift+ArrowDown');
    await expect(page.locator('[data-in-hand]')).toHaveText('B');
    await expect(page.locator('.cm-content')).toHaveText(B);
    await expect(page.locator('.cm-content')).toBeFocused();
    await page.keyboard.press('Alt+Shift+KeyD');
    await expect.poll(() => all(page)).toEqual([A, B, B]);
    await page.keyboard.press('Alt+Shift+KeyN');
    await expect(page.locator('[data-in-hand]')).toHaveText('D');
    await expect(card(page, 'metric').locator('[data-tray-search]')).toBeFocused();
  });

  test('on a phone the box is there without pointing, and nothing goes sideways', async ({
    browser,
    baseURL,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      ...(baseURL === undefined ? {} : { baseURL }),
    });
    const page = await context.newPage();
    await open(page, `${PAGE}&q=${encodeURIComponent(`sum by (service) (${A})`)}&cmp=1d`);
    await expect(drawn(page)).toBeVisible();
    await card(page, 'metric').locator('[data-tray-search]').fill('payments pool');
    await metric(page, B).locator('[data-tick]').tap();
    await expect.poll(() => all(page)).toHaveLength(2);
    await expect(page.getByRole('button', { name: /^Query A: / })).toBeVisible();
    const wide = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(wide).toBeLessThanOrEqual(0);
    await context.close();
  });
});

test.describe('e2e:prom-page-several (server)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  test('a query with a day earlier is two reads, and stays two at a refresh', async ({ page }) => {
    const reads: { query: string; from: number }[] = [];
    page.on('request', (r) => {
      if (!r.url().includes('/query/promql/range')) return;
      const body = r.postDataJSON() as { query: string; from: number };
      reads.push({ query: body.query, from: body.from });
    });
    const WIN = 'from=2026-01-01T00:00:00.000Z&to=2026-01-01T01:00:00.000Z&refresh=off';
    await open(page, `/t/demo/query/promql?${WIN}&q=pods_cpu&cmp=1d`);
    // What is fetched ahead of the time shown is of another time than these two.
    const DAY = 24 * 3_600_000;
    const pair = () => {
      const now = reads.find((r) => reads.some((x) => r.from - x.from > DAY / 2))?.from;
      const then = reads.find((r) => (now ?? 0) - r.from > DAY / 2)?.from;
      return [now, then].map((from) => reads.filter((r) => r.from === from).length);
    };
    await expect.poll(pair).toEqual([1, 1]);
    await page.waitForTimeout(800);
    expect(pair()).toEqual([1, 1]);
    await page.getByRole('button', { name: 'Refresh now' }).click();
    await expect.poll(pair).toEqual([2, 2]);
    await page.waitForTimeout(800);
    expect(pair()).toEqual([2, 2]);
    expect(new Set(reads.map((r) => r.query)).size).toBe(1);
  });
});

/**
 * `e2e:prom-page-steps`: the values and the order of a query's functions, two metrics together, a label of another metric and
 * patterns on the PromQL page, over both sources of the stub (T09 §4.9, SRF-029).
 */
import { expect, test, type Page } from '@playwright/test';
import { open, searchOf } from './helpers.ts';

const PAGE = (tenant: string, q: string) =>
  `/t/${tenant}/query/promql?from=now-1h&to=now&refresh=off&q=${encodeURIComponent(q)}`;
const W = '[$__rate_interval]';
const query = (page: Page) => expect.poll(() => searchOf(page)['q'] ?? '');
const card = (page: Page, kind: string) => page.locator(`[data-tray="${kind}"]`);
const step = (page: Page, fn: string) => page.locator(`[data-step="${fn}"]`);
const ready = (page: Page) => page.locator('[data-chart-frame][data-frame-ready="true"]');

/** Nothing of a row reaches over it, its fields and buttons are in line, and the buttons end where those of the others do. */
async function expectTidy(page: Page): Promise<void> {
  const rows = await page.locator('[data-steps] > li').evaluateAll((all) =>
    all.map((li) => {
      const r = li.getBoundingClientRect();
      const inside = [...li.querySelectorAll('button, input, code')].map((x) =>
        x.getBoundingClientRect(),
      );
      return {
        over: inside.some(
          (x) =>
            x.left < r.left + 2 || x.right > r.right - 1 || x.top < r.top || x.bottom > r.bottom,
        ),
        cut: [...li.querySelectorAll('code, small')].some(
          (x) => x.scrollWidth > x.clientWidth + 1 && getComputedStyle(x).display !== 'inline',
        ),
        end: Math.round(r.right - Math.max(...inside.map((x) => x.right))),
      };
    }),
  );
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.filter((r) => r.over || r.cut)).toEqual([]);
  expect(new Set(rows.map((r) => r.end)).size).toBe(1);
}

test.describe('e2e:prom-page-steps', () => {
  test('values are changed in their rows, and the order by the buttons', async ({ page }) => {
    const rate = `rate(http_requests_total${W})`;
    await open(page, PAGE('demo', `topk(10, sum by (service) (${rate}))`));
    await expect(ready(page)).toBeVisible();
    await expectTidy(page);
    await step(page, 'rate').getByRole('button', { name: 'Time of rate' }).click();
    await page.getByRole('option', { name: '5m', exact: true }).click();
    await query(page).toBe('topk(10, sum by (service) (rate(http_requests_total[5m])))');
    const top = step(page, 'topk').getByRole('textbox', { name: 'Number of topk' });
    await top.fill('3');
    await top.press('Enter');
    await query(page).toBe('topk(3, sum by (service) (rate(http_requests_total[5m])))');
    await step(page, 'sum').getByRole('button', { name: 'Labels of sum' }).click();
    await page.getByRole('option', { name: 'method' }).click();
    await query(page).toBe('topk(3, sum by (service, method) (rate(http_requests_total[5m])))');
    await page.keyboard.press('Escape');
    await expectTidy(page);
    await page.goBack();
    await query(page).toBe('topk(3, sum by (service) (rate(http_requests_total[5m])))');
  });

  test('two metrics by the keys alone', async ({ page }) => {
    await open(page, PAGE('demo', `rate(cache_hits_total${W})`));
    await card(page, 'function')
      .getByRole('textbox', { name: 'Find a function' })
      .fill('ratio share');
    await page.keyboard.press('Enter');
    const find = page.getByRole('searchbox', { name: 'Find the other metric' });
    await expect(find).toBeFocused();
    await page.keyboard.type('cache misses');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await query(page).toBe(`rate(cache_hits_total${W}) / rate(cache_misses_total${W}) * 100`);
    await expect(step(page, 'share_of').getByText('9 of 9')).toBeVisible();
    await expectTidy(page);
  });

  for (const s of [
    {
      tenant: 'demo',
      metric: 'checkout_orders_total',
      label: 'version',
      from: 'app_build_info',
      on: 'service',
    },
    {
      tenant: 'sandbox',
      metric: 'press_strokes_total',
      label: 'firmware',
      from: 'press_firmware_info',
      on: 'press',
    },
  ]) {
    test(`${s.tenant}: a label of another metric in one press`, async ({ page }) => {
      await open(page, PAGE(s.tenant, `rate(${s.metric}${W})`));
      const labels = card(page, 'label');
      await labels.getByRole('textbox').fill(s.label);
      const row = labels.locator(`[data-key=" lent ${s.label}"]`);
      await row.hover();
      await row.getByRole('button', { name: `Group by ${s.label}` }).click();
      await query(page).toBe(
        `sum by (${s.label}) (rate(${s.metric}${W}) * on (${s.on}) group_left (${s.label}) group by (${s.on}, ${s.label}) (${s.from}))`,
      );
      await expect(ready(page)).toBeVisible();
      await expectTidy(page);
    });
  }

  test('a pattern of a label', async ({ page }) => {
    await open(page, PAGE('demo', 'go_goroutines'));
    await card(page, 'label').getByRole('button', { name: /^pod,/ }).first().click();
    await card(page, 'value').getByRole('button', { name: 'Pattern' }).click();
    await expect(page.getByRole('textbox', { name: 'Text to look for in pod' })).toBeFocused();
    await page.keyboard.type('-1');
    await expect(card(page, 'value').getByText(/^Fits \d+ of \d+ series$/)).toBeVisible();
    await page.keyboard.press('Enter');
    await query(page).toBe('go_goroutines{pod=~".*-1.*"}');
  });

  test('many functions: each row keeps its height, and they scroll', async ({ page }) => {
    const one = `rate(http_requests_total${W})`;
    await open(
      page,
      PAGE(
        'demo',
        `max(topk(5, abs(sum by (service, namespace) (max_over_time(${one}[1h:1m]))) * 2 > 0.1))`,
      ),
    );
    await expect(page.locator('[data-steps] > li')).toHaveCount(8);
    await expectTidy(page);
    const low = await page
      .locator('[data-steps] > li')
      .evaluateAll((all) => Math.min(...all.map((x) => x.getBoundingClientRect().height)));
    expect(low).toBeGreaterThanOrEqual(28);
    await step(page, 'max').getByRole('button', { name: 'Take max out' }).click();
    await query(page).toBe(
      `topk(5, abs(sum by (service, namespace) (max_over_time(${one}[1h:1m]))) * 2 > 0.1)`,
    );
  });

  test('on a phone the rows fit, and nothing scrolls sideways', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(
      page,
      PAGE('demo', `topk(10, sum by (service) (rate(http_requests_total${W}) * 60))`),
    );
    await page.getByRole('radio', { name: 'Functions' }).click();
    await expect(step(page, 'rate')).toBeVisible();
    await expectTidy(page);
    const wide = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(wide).toBeLessThanOrEqual(0);
  });
});

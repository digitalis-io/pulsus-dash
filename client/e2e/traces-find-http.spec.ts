/**
 * `e2e:traces-find-http` (SRF-040, T09-025): the page that finds traces through our server, over the made-up source: what is
 * counted, listed and opened agrees, and a press on a value finds its steps.
 */
import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { enc, open } from './helpers.ts';

const TIME = `from=${enc('2026-11-18T13:35:00.000Z')}&to=${enc('2026-11-18T14:35:00.000Z')}&refresh=off`;
const PAGE = `${HTTP_BFF}/t/demo/query/traceql?${TIME}`;

test.describe('e2e:traces-find-http', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.setTimeout(60_000);

  test('the numbers of the parts agree, and the slowest failed request opens', async ({ page }) => {
    await open(page, PAGE);
    // One every ten seconds.
    await expect(page.getByText(/^3[56]\d requests$/)).toBeVisible();
    const rows = page.locator('[data-groups] button[data-row]');
    await expect(rows.filter({ hasText: 'made-up-' }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /^List by service\.name/ })).toBeVisible();
    await rows.filter({ hasText: 'made-up-fraud' }).click();
    await page.getByRole('button', { name: 'Failed only' }).click();
    await expect(page.getByText(/^[\d,]+ steps$/)).toBeVisible();
    const slowest = page.getByRole('button', { name: 'Show the slowest' });
    if (await slowest.isVisible()) await slowest.click();
    await expect(page.getByText(/^all \d+, the slowest first$/)).toBeVisible();
    const first = page.locator('[data-traces] a[data-row]').first();
    const took = (await first.locator('b').textContent()) ?? '';
    await first.click();
    await expect(page.locator('main').getByRole('heading', { level: 2 }).first()).toContainText(
      took,
    );
  });

  test('two steps of one request are found, and what can’t be counted says so', async ({
    page,
  }) => {
    const q = enc('{ nestedSetParent < 0 } && { span.attempt = 3 }');
    await open(page, `${PAGE}&q=${q}`);
    await expect(page.getByText(/by time and duration of the whole request/)).toBeVisible();
    await expect(page.getByText('This list can’t be counted over two steps.')).toBeVisible();
    await expect(page.locator('[data-traces] a[data-row]').first()).toBeVisible();
  });
});

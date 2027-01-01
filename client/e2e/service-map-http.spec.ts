/**
 * `e2e:service-map-http` (SRF-085, SRF-087, T07-039): the map of calls through the server, over the made-up source: counted, told apart by
 * what the data says, what records nothing named by another attribute, and a part of the requests as a sample.
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { open } from './helpers.ts';

const TIME = 'from=2026-11-18T13:30:00.000Z&to=2026-11-18T14:30:00.000Z&refresh=off';
const map = (page: Page) => page.getByRole('group', { name: /^Map of calls/ });
const box = (page: Page, name: string) => map(page).getByRole('button', { name: `${name},` });

test.describe('e2e:service-map-http', () => {
  test.skip(PREVIEW, NEEDS_BFF);

  test('who calls whom, as the source counts it', async ({ page }) => {
    await open(page, `${HTTP_BFF}/t/demo/query/traceql/map?${TIME}`);
    await expect(map(page)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/^counted from 3\d\d requests$/)).toBeVisible();
    // Payments gives up waiting; fraud itself knows nothing of that.
    await expect(page.locator('main').getByRole('heading', { level: 2 }).first()).toHaveText(
      /\d+ % of the calls from made-up-payments to made-up-fraud fail\./,
    );
    await box(page, 'made-up-orders').click();
    const side = page.getByRole('complementary', { name: 'On the map' });
    await expect(side.getByText(/^From all its \d+ calls\.$/)).toBeVisible();
    await expect(side.getByRole('button', { name: /^kafka.*only sent/ })).toBeVisible();
  });

  test('a region: the numbers are those of a sample, and that is said', async ({ page }) => {
    const q = encodeURIComponent('{ resource.cloud.region = "eu-west" }');
    await open(page, `${HTTP_BFF}/t/demo/query/traceql/map?${TIME}&q=${q}`);
    await expect(map(page)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('all numbers are of these requests')).toBeVisible();
    await expect(page.getByText(/worked out from the sample\.$/)).toBeVisible();
    await page.getByRole('button', { name: 'Take out: cloud.region is eu-west' }).click();
    await expect(page.getByText('all numbers are of these requests')).toBeHidden({
      timeout: 30_000,
    });
  });

  test('what records nothing, by another attribute', async ({ page }) => {
    await open(page, `${HTTP_BFF}/t/demo/query/traceql/map?${TIME}&outside=span.server.address`);
    await expect(map(page)).toBeVisible({ timeout: 30_000 });
    await expect(
      page.getByRole('button', { name: /^What records nothing is named by server\.address/ }),
    ).toBeVisible();
  });
});

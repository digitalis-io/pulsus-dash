import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';

const HEADER = 'x-pulsus-version';

/** A page older than the server says so after two minutes, and not before; one of the same build never (#423). */
test.describe('e2e:updated-hint', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  test('nothing for the page of this server; after an update one line, and Reload', async ({
    page,
  }) => {
    await page.clock.install();
    const hint = page.getByRole('status').filter({ hasText: 'PulsusIX was updated.' });
    /** Goes to a page and back, and gives the commits that its answers named. */
    const goAbout = async (): Promise<Set<string>> => {
      const named = new Set<string>();
      for (const name of ['Rules', 'Boards']) {
        const answer = page.waitForResponse((r) => r.url().includes('/api/dash/v1/'));
        await page.getByRole('navigation').getByRole('link', { name, exact: true }).first().click();
        named.add((await (await answer).allHeaders())[HEADER] ?? '');
      }
      return named;
    };
    await page.goto('/');
    await page.locator('html[data-shell-ready="true"]').waitFor();
    // The page and the server are of one commit.
    const own = await goAbout();
    expect([...own]).toEqual([expect.stringMatching(/^[0-9a-f]{40}$/)]);
    await page.clock.fastForward(130_000);
    await goAbout();
    await expect(hint).toHaveCount(0);

    // The server is replaced by one of another commit.
    const other = 'f'.repeat(40);
    await page.route('**/api/dash/v1/**', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), [HEADER]: other } });
    });
    expect([...(await goAbout())]).toEqual([other]);
    await expect(hint).toHaveCount(0);
    await page.clock.fastForward(125_000);
    await goAbout();
    await expect(hint).toBeVisible();

    // Nothing reloads by itself; the button does.
    await page.unrouteAll({ behavior: 'wait' });
    await page.evaluate(() => {
      document.documentElement.dataset['old'] = '';
    });
    await hint.getByRole('button', { name: 'Reload' }).click();
    await page.locator('html[data-shell-ready="true"]:not([data-old])').waitFor();
    await expect(hint).toHaveCount(0);
  });
});

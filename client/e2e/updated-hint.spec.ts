import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard } from './boardApi.ts';

const HEADER = 'x-pulsus-version';
const REFRESH_MS = 30_000;

/** A page older than the server says so after two minutes, and not before; one of the same build never (#423). */
test.describe('e2e:updated-hint', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  test('nothing for the page of this server; after an update one line, and Reload', async ({
    page,
    request,
  }) => {
    test.setTimeout(60_000);
    const uid = await createBoard(request, `Updated ${crypto.randomUUID()}`, [
      { id: 'a', title: 'Memory', text: 'node_memory_free_bytes', grid: [0, 0, 6, 8] },
    ]);
    await page.clock.install();
    const hint = page.getByRole('status').filter({ hasText: 'PulsusIX was updated.' });
    // Whether the data source has anything for the panel doesn't matter here.
    const query = () => page.waitForResponse((r) => r.url().includes('/api/dash/v1/query/'));
    /** Lets the board refresh, and gives the commit that its answer named. */
    const refresh = async (): Promise<string> => {
      const answer = query();
      await page.clock.fastForward(REFRESH_MS + 1000);
      const r = await answer;
      await r.finished();
      return (await r.allHeaders())[HEADER] ?? '';
    };
    const first = query();
    await page.goto(`/t/demo/board/${uid}?from=now-1h&to=now&refresh=30s`);
    await first;
    await page.locator('html[data-shell-ready="true"]').waitFor();
    // The page and the server are of one commit.
    for (let i = 0; i < 6; i++) expect(await refresh()).toMatch(/^[0-9a-f]{40}$/);
    await expect(hint).toHaveCount(0);

    // The server is replaced by one of another commit.
    const other = 'f'.repeat(40);
    await page.route('**/api/dash/v1/**', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), [HEADER]: other } });
    });
    for (let i = 0; i < 3; i++) expect(await refresh()).toBe(other);
    await expect(hint).toHaveCount(0);
    for (let i = 0; i < 3; i++) await refresh();
    await expect(hint).toBeVisible();

    // Nothing reloads by itself; the button does.
    await page.unrouteAll({ behavior: 'wait' });
    await page.evaluate(() => {
      document.documentElement.dataset['old'] = '';
    });
    await page.getByRole('button', { name: 'Reload', exact: true }).click();
    await page.locator('html[data-shell-ready="true"]:not([data-old])').waitFor();
    await expect(hint).toHaveCount(0);
  });
});

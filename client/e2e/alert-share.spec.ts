/**
 * `e2e:alert-share` (#794; #792 §4.6), against the stub: one press copies the same link from an alert's row
 * and from its page, by pointer and by keyboard, and says so; without a clipboard the link is there to
 * copy by hand. That a colleague's browser opens it, also after the rule was renamed, is in
 * `routing.spec.ts` (`e2e:alert-event`), with a real alert. Chromium only.
 */
import { expect, test, type Page } from '@playwright/test';
import { open } from './helpers.ts';

const LIST = '/t/demo/alerts/history?from=now-6h&to=now&refresh=off';
const row = (page: Page, n: number) => page.locator('[data-event]').nth(n);
const copied = (page: Page): Promise<string> => page.evaluate(() => navigator.clipboard.readText());
const LINK = /^http:\/\/[^/]+\/t\/demo\/alerts\/history\/[a-z0-9-]+\/[0-9a-f]{32}\/\d+$/;

test.describe('e2e:alert-share (stub)', () => {
  test('the same link from the row and from the page, and it says that it was copied', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await open(page, LIST);
    const share = row(page, 4).getByRole('button', { name: /^Share / });
    await share.click();
    await expect(row(page, 4).getByText('Link copied')).toBeVisible();
    const fromRow = await copied(page);
    expect(fromRow).toMatch(LINK);
    expect(new URL(page.url()).pathname).toBe('/t/demo/alerts/history');
    // It goes by itself.
    await expect(row(page, 4).getByText('Link copied')).toHaveCount(0);

    // By keyboard: right from the row, Enter, left back.
    await row(page, 0).focus();
    await page.keyboard.press('ArrowRight');
    await expect(row(page, 0).getByRole('button', { name: /^Share / })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(row(page, 0).getByRole('status')).toHaveText('Link copied');
    expect(await copied(page)).not.toBe(fromRow);
    await page.keyboard.press('ArrowLeft');
    await expect(row(page, 0)).toBeFocused();

    await row(page, 4).getByRole('link').click();
    const button = page.getByRole('button', { name: 'Share', exact: true });
    const wide = (await button.boundingBox())?.width;
    await button.click();
    await expect(button.getByText('Copied')).toBeVisible();
    expect((await button.boundingBox())?.width).toBe(wide);
    expect(await copied(page)).toBe(fromRow);

    await page.goBack();
    await page.getByRole('button', { name: 'Share view' }).click();
    await expect.poll(() => copied(page)).toMatch(/history\?from=20[^&]+&to=20[^&]+&refresh=off$/);
  });

  for (const width of [1440, 600]) {
    test(`without a clipboard the link is shown, selected, at ${String(width)} px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
      });
      await open(page, LIST);
      await row(page, 2)
        .getByRole('button', { name: /^Share / })
        .click();
      const field = page.getByRole('textbox', { name: 'Share link' });
      await expect(field).toBeFocused();
      await expect(field).toHaveValue(LINK);
      expect(await page.evaluate(() => window.getSelection()?.toString())).toMatch(LINK);
      await expect(page.getByText('Could not copy the link')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(row(page, 2).getByRole('button', { name: /^Share / })).toBeFocused();
    });
  }
});

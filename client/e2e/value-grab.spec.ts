/** `e2e:value-grab`: C over a chart gives its values as JSON that is as it is seen, and fits the window, on a phone too. */
import { expect, test } from '@playwright/test';
import { open } from './helpers.ts';

for (const [name, viewport] of [
  ['desktop', { width: 1280, height: 800 }],
  ['phone', { width: 390, height: 760 }],
] as const) {
  test(`e2e:value-grab ${name}`, async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.setViewportSize(viewport);
    await open(page, '/t/demo/query/promql?from=now-1h&to=now&refresh=off&q=http_requests_total');
    const slider = page
      .locator('[data-chart-frame][data-frame-ready="true"]')
      .getByRole('slider')
      .first();
    await slider.focus();
    await page.keyboard.press('End');
    await expect(page.locator('[data-chart-tooltip]')).toBeVisible();
    await page.keyboard.press('c');
    const dialog = page.getByRole('dialog', { name: 'Values as text' });
    const values = dialog.getByRole('textbox', { name: 'Values' });
    await expect(values).toBeFocused();
    const seen = await values.inputValue();
    expect(JSON.parse(seen)).toHaveProperty('time');
    expect(seen).toContain('\n  "value": ');
    const copied = () => page.evaluate(() => navigator.clipboard.readText());
    await page.keyboard.press('Control+c');
    await expect.poll(copied).toBe(seen);
    // Nothing runs out of it, and the window is no higher than it needs.
    const fits = () =>
      values.evaluate((el) => [
        el.scrollWidth - el.clientWidth,
        el.scrollHeight - el.clientHeight,
        Math.max(0, el.ownerDocument.documentElement.scrollWidth - window.innerWidth),
      ]);
    await expect.poll(fits).toEqual([0, 0, 0]);
    expect((await dialog.boundingBox())?.height ?? 0).toBeLessThan(600);
    // By keys: the format, which stays chosen for the next time.
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Enter');
    await expect(values).toHaveValue(/^shown +/m);
    await dialog.getByRole('button', { name: 'Copy' }).click();
    await expect(dialog.getByRole('status')).toHaveText('Copied');
    await expect.poll(copied).toBe(await values.inputValue());
  });
}

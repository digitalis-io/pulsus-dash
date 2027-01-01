/** `golden:board-history` (SRF-023), on the stub in both themes: the rows of every kind, with the saves of one person open, and the dialog of a restore. Chromium only (T05-005). */
import { expect, test } from '@playwright/test';
import { animationsDone, open } from './helpers.ts';

for (const theme of ['dark', 'light'] as const)
  for (const size of ['wide', 'phone'] as const)
    test(`golden:board-history ${size} ${theme}`, async ({ page }) => {
      await page.setViewportSize(
        size === 'phone' ? { width: 390, height: 2100 } : { width: 1440, height: 1100 },
      );
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await open(page, '/t/demo/board/b-1/history');
      await page.getByRole('button', { name: 'Show the 5 saves' }).click();
      await page.mouse.move(0, 0);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.evaluate(() => {
        document.getAnimations().forEach((a) => {
          a.finish();
        });
      });
      await expect(page.getByRole('main')).toHaveScreenshot(`${size}-${theme}.png`);
      if (size === 'phone') return;
      await page.getByRole('button', { name: 'Restore version 7…' }).click();
      const dialog = page.getByRole('dialog', { name: 'Restore version 7?' });
      await expect(dialog.getByRole('button', { name: 'Restore' })).toBeEnabled();
      await animationsDone(page);
      await expect(dialog).toHaveScreenshot(`restore-${theme}.png`);
    });

/**
 * `golden:import` (#888 part B): the import dialog in both themes, on the stub: before any file, with files of each
 * kind, after the import, and on a narrow window. Chromium only (T05-005).
 */
import { expect, test, type Page } from '@playwright/test';
import { AREAS, seedTree } from './boardTreeKit.ts';
import { open } from './helpers.ts';
import { addFiles, importDialog, importReady } from './importFiles.ts';

const SCENES: Readonly<Record<string, (page: Page) => Promise<void>>> = {
  empty: () => Promise.resolve(),
  files: (page) => addFiles(page),
  done: async (page) => {
    await addFiles(page);
    await importDialog(page).getByRole('button', { name: 'Import 2 boards' }).click();
    await importDialog(page).getByText('2 imported').waitFor();
  },
  narrow: async (page) => {
    await page.setViewportSize({ width: 400, height: 760 });
    await addFiles(page);
    await importDialog(page)
      .getByRole('option', { name: /^Checkout/ })
      .click();
    await importDialog(page).getByRole('button', { name: 'All dashboards' }).waitFor();
  },
};

for (const [name, act] of Object.entries(SCENES)) {
  for (const theme of ['dark', 'light'] as const) {
    test(`golden:import ${name} ${theme}`, async ({ page }) => {
      await seedTree(page, AREAS, [], theme);
      await open(page, '/t/demo/boards');
      await page.getByRole('main').getByRole('button', { name: 'Import dashboards…' }).click();
      await importReady(page);
      await act(page);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.evaluate(() => {
        document.getAnimations().forEach((a) => {
          a.finish();
        });
      });
      await expect(importDialog(page)).toHaveScreenshot(`${name}-${theme}.png`);
    });
  }
}

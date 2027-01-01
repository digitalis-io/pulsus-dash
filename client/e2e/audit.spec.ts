/**
 * `e2e:audit` (ENT-018, #992), on the stub: the audit log with the keyboard, from Admin to the exact change of an entry and to
 * everything about one thing; the export; how long the log is kept, shorter and back; axe in both themes, and nothing wider than the window from a phone to a desktop.
 */
import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { animationsDone, dropTreeLabels, open } from './helpers.ts';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const PAGE = '/t/demo/admin/audit?from=now-30d&to=now';
const RULE = 'Changed the alert rule Checkout error ratio';
const rows = (page: Page) => page.locator('[data-entry]');
/** Thirteen months instead of 37, by keyboard, up to the server's question. */
async function askShorter(page: Page) {
  await page.getByRole('button', { name: 'Keep for 37 months…' }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'How long the audit log is kept' });
  await dialog.getByRole('button', { name: /Keep entries for/ }).focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Home');
  await page.keyboard.press('Enter');
  await dialog.getByRole('button', { name: 'Keep for 13 months' }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog.getByText(/^All entries from before 19 Oct 2025.*\(3 now\)/)).toBeVisible();
  return dialog;
}

test.describe('e2e:audit', () => {
  test('by keyboard: from Admin to what changed, to all about one thing, and back', async ({
    page,
  }) => {
    await open(page, '/t/demo/admin');
    await page.getByRole('link', { name: 'Open the audit log' }).focus();
    await page.keyboard.press('Enter');
    await expect(rows(page)).toHaveCount(50);

    const show = page.getByRole('button', { name: `Show what changed: ${RULE}` }).first();
    await show.focus();
    await page.keyboard.press('Enter');
    const row = rows(page).filter({ hasText: 'Severity: from SEV3 to SEV2' });
    await expect(row).toBeVisible();
    const hide = row.getByRole('button', { name: `Hide what changed: ${RULE}` });
    await expect(hide).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(row.getByRole('link', { name: 'Open' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(row.getByRole('button', { name: 'Only this' })).toBeFocused();
    // The open entry is in the address.
    await page.reload();
    await expect(row).toBeVisible();

    await row.getByRole('button', { name: 'Only this' }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/resource=alert_rule%3Ar-1/);
    await expect(page.getByRole('group', { name: 'What was found' })).toBeFocused();
    await expect(rows(page).filter({ hasNotText: 'Checkout error ratio' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Show everything again' }).focus();
    await page.keyboard.press('Enter');
    await expect(rows(page)).toHaveCount(50);

    await page.getByRole('button', { name: /^Kind / }).focus();
    await page.keyboard.press('Enter');
    await page.keyboard.type('Sil');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/kind=silence/);
    await expect(rows(page)).toHaveCount(2);
  });

  test('the export is saved, with its last line', async ({ page }) => {
    await open(page, `${PAGE}&kind=user`);
    await page.getByRole('button', { name: 'Export', exact: true }).focus();
    await page.keyboard.press('Enter');
    const saved = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: 'As lines of JSON' }).press('Enter');
    const file = await saved;
    expect(file.suggestedFilename()).toBe('audit-log.jsonl');
    await expect(page.getByRole('status').filter({ hasText: 'Saved as' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Export', exact: true })).toBeFocused();
    expect(
      readFileSync(await file.path(), 'utf8')
        .trimEnd()
        .split('\n')
        .at(-1),
    ).toBe('{"end":true,"entries":3}');
  });

  test('by keyboard: kept for a shorter time, which is told first, and brought back', async ({
    page,
  }) => {
    await open(page, '/t/demo/admin/audit?from=2025-09-01T00:00:00Z&to=2025-10-01T00:00:00Z');
    await expect(rows(page)).toHaveText([/Renamed the folder Archive/]);
    const dialog = await askShorter(page);
    await expect(rows(page)).toHaveCount(1);
    await expect(dialog.getByRole('status').first()).toBeFocused();
    const hide = dialog.getByRole('button', { name: 'Hide these entries' });
    await expect(hide).toBeEnabled();
    await hide.focus();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('button', { name: 'Keep for 13 months…' })).toBeFocused();
    await expect(
      page.getByText(/^The audit log is kept for 13 months now\. Entries/),
    ).toBeVisible();
    await expect(rows(page)).toHaveCount(0);

    await page.getByRole('button', { name: 'Bring them back…' }).focus();
    await page.keyboard.press('Enter');
    await dialog.getByRole('button', { name: /Keep entries for/ }).focus();
    await page.keyboard.press('Enter');
    await page.keyboard.type('37');
    await page.keyboard.press('Enter');
    await dialog.getByRole('button', { name: 'Keep for 37 months' }).focus();
    await page.keyboard.press('Enter');
    await expect(rows(page)).toHaveText([/Renamed the folder Archive/]);
    await expect(page.getByRole('button', { name: 'Bring them back…' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Keep for 37 months…' })).toBeFocused();
  });

  for (const theme of ['dark', 'light'] as const)
    test(`axe, ${theme}: the list, an open entry, the export, nothing found, a shorter time`, async ({
      page,
    }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      const check = async (): Promise<void> => {
        await animationsDone(page);
        const r = await new AxeBuilder({ page }).withTags(TAGS).analyze();
        dropTreeLabels(r.violations);
        const found = r.violations.filter((v) => v.nodes.length > 0);
        expect(found.map((v) => [v.id, v.nodes.map((n) => n.html)])).toEqual([]);
      };
      await open(page, PAGE);
      await expect(rows(page)).toHaveCount(50);
      await page
        .getByRole('button', { name: `Show what changed: ${RULE}` })
        .first()
        .click();
      await expect(page.getByText('Severity: from SEV3 to SEV2')).toBeVisible();
      await check();
      await page.getByRole('button', { name: 'Export', exact: true }).click();
      await expect(page.getByRole('menu')).toBeVisible();
      await check();
      await page.keyboard.press('Escape');
      await open(page, `${PAGE}&kind=secret`);
      await expect(page.getByText(/^Nobody did this between/)).toBeVisible();
      await check();
      const dialog = await askShorter(page);
      await expect(dialog.getByRole('button', { name: 'Hide these entries' })).toBeEnabled();
      await check();
      await dialog.getByRole('button', { name: 'Hide these entries' }).click();
      await expect(page.getByRole('button', { name: 'Bring them back…' })).toBeVisible();
      await check();
    });

  for (const width of [390, 768, 1024, 1280, 1440])
    test(`nothing is wider than ${String(width)} px, and every button can be pressed`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await open(page, `${PAGE}&token=t-prod`);
      await page
        .getByRole('button', { name: 'Show what changed: Changed the contact point Payments' })
        .first()
        .click();
      await expect(page.getByText('192.0.2.17')).toBeVisible();
      const dialog = await askShorter(page);
      await expect(dialog.getByRole('button', { name: 'Hide these entries' })).toBeInViewport({
        ratio: 1,
      });
      await dialog.getByRole('button', { name: 'Hide these entries' }).click();
      await expect(dialog).toBeHidden();
      const wide = await page.evaluate(() => {
        const main = document.querySelector('main');
        return [
          document.documentElement.scrollWidth - innerWidth,
          (main?.scrollWidth ?? 0) - (main?.clientWidth ?? 0),
        ];
      });
      expect(Math.max(...wide)).toBeLessThanOrEqual(0);
      const small = await page
        .getByRole('main')
        .getByRole('button')
        .evaluateAll((all) =>
          all
            .map((b) => [b.getAttribute('aria-label') ?? b.textContent, b.getBoundingClientRect()])
            .filter(([, r]) => (r as DOMRect).width < 24 || (r as DOMRect).height < 24)
            .map(([name]) => name),
        );
      expect(small).toEqual([]);
      for (const name of ['Keep for 13 months…', 'Bring them back…', 'Export'])
        await expect(page.getByRole('button', { name })).toBeInViewport({ ratio: 1 });
      for (const name of ['Only this', 'Only terraform'])
        await expect(page.getByRole('button', { name }).first()).toBeInViewport({ ratio: 1 });
    });
});

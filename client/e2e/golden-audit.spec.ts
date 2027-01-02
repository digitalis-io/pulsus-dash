/** `golden:audit` (ENT-018, #992), on the stub in both themes: the entries of every kind, one open and one of a Personal area, a filter that finds nothing, and a shorter time as it is asked about and after, the three outcomes of a check, and the copy of the log while all is well and while it fails. Chromium only (T05-005). */
import { expect, test } from '@playwright/test';
import { animationsDone, open } from './helpers.ts';

for (const theme of ['dark', 'light'] as const)
  for (const size of ['wide', 'phone'] as const)
    test(`golden:audit ${size} ${theme}`, async ({ page }) => {
      await page.setViewportSize(
        size === 'phone' ? { width: 390, height: 1400 } : { width: 1440, height: 1000 },
      );
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      const shot = async (name: string): Promise<void> => {
        await page.mouse.move(0, 0);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await animationsDone(page);
        // What is in sight, with the filters on top: the whole list would hide them under the header.
        await page.evaluate(() => {
          window.scrollTo(0, 0);
        });
        await expect(page).toHaveScreenshot(`${name}-${size}-${theme}.png`);
      };
      await open(page, '/t/demo/admin/audit?from=now-30d&to=now');
      await page
        .getByRole('button', { name: 'Show what changed: Changed the alert rule Checkout' })
        .first()
        .click();
      await expect(page.getByText('Severity: from SEV3 to SEV2')).toBeVisible();
      await shot('list');
      await open(page, '/t/demo/admin/audit?from=now-30d&to=now&kind=board');
      await page
        .getByRole('button', { name: 'Show what changed: Made the board Salary costs' })
        .click();
      await expect(page.getByText('Title: Salary costs')).toBeVisible();
      await shot('personal');
      await open(page, '/t/demo/admin/audit?from=now-30d&to=now&kind=secret');
      await expect(page.getByText(/^Nobody did this/)).toBeVisible();
      await shot('empty');
      await open(page, '/t/demo/admin/audit?from=now-30d&to=now');
      await page.getByRole('button', { name: 'Keep for 37 months…' }).click();
      await page.getByRole('button', { name: /Keep entries for/ }).click();
      await page.getByRole('option', { name: '13 months' }).click();
      await page.getByRole('button', { name: 'Keep for 13 months', exact: true }).click();
      const hide = page.getByRole('button', { name: 'Hide these entries' });
      await expect(hide).toBeEnabled();
      await shot('keep-asked');
      await hide.click();
      await expect(page.getByRole('button', { name: 'Bring them back…' })).toBeVisible();
      await shot('keep-hidden');
      for (const how of ['', 'look', 'gap']) {
        await open(page, '/t/demo/admin/audit?from=now-30d&to=now');
        await page.evaluate((h) => {
          localStorage.setItem('pulsus-dash.stub.audit', h);
        }, how);
        await page.getByRole('button', { name: 'Check', exact: true }).click();
        await expect(page.getByText(/^(Unbroken|Broken)/)).toBeVisible();
        if (how === '')
          await page.getByRole('button', { name: 'Compare with a noted hash' }).click();
        await expect(page.getByRole('button', { name: 'Close' })).toBeEnabled();
        await shot(`check-${how === '' ? 'sound' : how}`);
      }
      for (const [how, says] of [
        ['fine', /^Everything is copied to PulsusDB/],
        ['denied', /^Not copied to PulsusDB since/],
      ] as const) {
        await page.evaluate((h) => {
          localStorage.setItem('pulsus-dash.stub.auditCopy', h);
        }, how);
        await open(page, '/t/demo/admin/audit?from=now-30d&to=now');
        await expect(page.getByText(says)).toBeVisible();
        await shot(`copy-${how}`);
      }
    });

/**
 * `e2e:audit` (ENT-018, #992), on the stub: the audit log with the keyboard, from Admin to the exact change of an entry and to
 * everything about one thing; the export; how long the log is kept, shorter and back; the check of the log; how its copy goes; axe in both themes, and nothing wider than the window from a phone to a desktop.
 */
import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { animationsDone, dropTreeLabels, open } from './helpers.ts';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const PAGE = '/t/demo/admin/audit?from=now-30d&to=now';
const RULE = 'Changed the alert rule Checkout error ratio';
/** How the stub's check goes (`StubAudit.check`). */
const checkGoes = (page: Page, how: string) =>
  page.addInitScript((h) => {
    localStorage.setItem('pulsus-dash.stub.audit', h);
  }, how);
/** How the stub's copy goes (`StubAudit.copy`). */
const copyGoes = (page: Page, how: string) =>
  page.addInitScript((h) => {
    localStorage.setItem('pulsus-dash.stub.auditCopy', h);
  }, how);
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

  test('by keyboard: the log is checked, stopped, and a noted hash is found again', async ({
    page,
  }) => {
    await open(page, PAGE);
    const section = page.getByRole('region', { name: 'Is the log as it was written?' });
    const check = page.getByRole('button', { name: 'Check', exact: true });
    await check.focus();
    await page.keyboard.press('Enter');
    await expect(
      section.getByText(/^Unbroken from .* It begins with the very first/),
    ).toBeVisible();
    const noted = await section.getByText(/^Last hash/).textContent();
    await section.getByRole('button', { name: 'Compare with a noted hash' }).focus();
    await page.keyboard.press('Enter');
    await expect(section.getByRole('textbox', { name: 'The hash that was noted' })).toBeFocused();
    await page.keyboard.type(/[0-9a-f]{64}/.exec(noted ?? '')?.[0] ?? '');
    await page.keyboard.press('Enter');
    await expect(section.getByText(/^The hash that you gave is that of the entry/)).toBeVisible();
    const shut = section.getByRole('button', { name: 'Close' });
    await expect(shut).toBeEnabled();
    await shut.focus();
    await page.keyboard.press('Enter');
    await expect(section).toHaveCount(0);
    await expect(check).toBeFocused();

    await page.evaluate(() => {
      localStorage.setItem('pulsus-dash.stub.audit', 'slow');
    });
    await page.keyboard.press('Enter');
    await expect(section.getByText(/^30 entries checked/)).toBeVisible();
    await section.getByRole('button', { name: 'Stop' }).focus();
    await page.keyboard.press('Enter');
    // A second Enter, or a click where Stop was, leaves the outcome.
    await page.keyboard.press('Enter');
    await expect(section.getByText(/^So far it is unbroken/)).toBeVisible();
    await expect(section.getByRole('status')).toBeFocused();
    await section.getByRole('button', { name: 'Go on' }).click();
    await section.getByRole('button', { name: 'Stop' }).dblclick();
    await expect(section.getByText(/^So far it is unbroken/)).toBeVisible();
    await section.getByRole('button', { name: 'Close' }).click();
    await expect(section).toHaveCount(0);
  });

  test('a fault and the entries to look at lead to their entries, also far down', async ({
    page,
  }) => {
    await checkGoes(page, 'gap');
    await open(page, `${PAGE}&kind=user`);
    await page.getByRole('button', { name: 'Check', exact: true }).click();
    await expect(page.getByText(/^Broken: between the entries of/)).toBeVisible();
    await page.getByRole('button', { name: 'Show this entry' }).click();
    const linked = page.getByRole('region', { name: 'The entry of this address' });
    await expect(linked.getByText('Renamed the folder Payments')).toBeVisible();
  });

  for (const theme of ['dark', 'light'] as const)
    test(`axe, ${theme}: the list, an open entry, the export, nothing found, a shorter time, a check, a copy that fails`, async ({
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
      for (const how of ['', 'look', 'changed']) {
        await page.evaluate((h) => {
          localStorage.setItem('pulsus-dash.stub.audit', h);
        }, how);
        await page.getByRole('button', { name: 'Check', exact: true }).click();
        await expect(page.getByText(/^(Unbroken|Broken)/)).toBeVisible();
        await page.getByRole('button', { name: 'Compare with a noted hash' }).click();
        await page.getByRole('button', { name: 'Compare', exact: true }).click();
        await expect(page.getByText(/^A hash has 64 signs/)).toBeVisible();
        await check();
      }
      await copyGoes(page, 'mask');
      await open(page, PAGE);
      await expect(page.getByText(/^Not copied to PulsusDB since/)).toBeVisible();
      await check();
      await page.getByRole('button', { name: 'Show this entry' }).click();
      await expect(page).toHaveURL(/entry=/);
    });

  for (const width of [390, 768, 1024, 1280, 1440])
    test(`nothing is wider than ${String(width)} px, and every button can be pressed`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await checkGoes(page, 'look');
      await copyGoes(page, 'address');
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
      await page.getByRole('button', { name: 'Check', exact: true }).click();
      await expect(page.getByText(/^Last hash/)).toBeVisible();
      await page.getByRole('button', { name: 'Compare with a noted hash' }).click();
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
      // On a phone the notice of the copy and the check together are higher than the window.
      for (const name of ['Keep for 13 months…', 'Check', 'Bring them back…', 'Export']) {
        const button = page.getByRole('button', { name, exact: true });
        await button.scrollIntoViewIfNeeded();
        await expect(button).toBeInViewport({ ratio: 1 });
      }
      for (const name of ['Only this', 'Only terraform']) {
        const button = page.getByRole('button', { name }).first();
        await button.scrollIntoViewIfNeeded();
        await expect(button).toBeInViewport({ ratio: 1 });
      }
    });
});

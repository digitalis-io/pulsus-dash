/**
 * `e2e:board-deleted` (SRF-092): a board that is deleted is found on the page of deleted boards and brought back, with the
 * mouse and the keyboard, also when its folder is gone. On the stub.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { DEEP, seedTree } from './boardTreeKit.ts';
import { animationsDone, open } from './helpers.ts';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const row = (page: Page, name: string) =>
  page.getByRole('main').getByRole('row', { name: new RegExp(`^${name}`) });

/** By the menu of its row, or of the folder that is open. */
async function remove(page: Page, name: string, primary: string): Promise<void> {
  await page
    .getByRole('main')
    .getByRole('button', { name: `Actions for ${name}` })
    .click();
  await page.getByRole('menuitem', { name: 'Delete…' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: primary }).click();
  await expect(dialog).toHaveCount(0);
}
async function toDeleted(page: Page): Promise<void> {
  await page.getByRole('navigation', { name: 'Folder path' }).getByRole('link').first().click();
  await page.getByRole('button', { name: 'Deleted boards' }).click();
  await expect(page).toHaveURL(/\/deleted-boards\?/);
}

test.describe('e2e:board-deleted', () => {
  test('comes back to its folder with the keyboard, and opens from its row', async ({ page }) => {
    await seedTree(page, DEEP);
    await open(page, '/t/demo/boards?folder=shop');
    await remove(page, 'Conversion', 'Delete');
    await toDeleted(page);
    await expect(row(page, 'Conversion')).toContainText('Shared / Shop');
    await page.getByRole('searchbox', { name: 'Search deleted boards' }).fill('conv');
    await expect(page).toHaveURL(/q=conv/);
    await page.keyboard.press('ArrowDown');
    await expect(row(page, 'Conversion').getByRole('link')).toBeFocused();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(row(page, 'Conversion')).toContainText('Back in');
    const go = row(page, 'Conversion').getByRole('button', { name: 'Open “Conversion”' });
    await expect(go).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/board\/s-2\?/);
  });

  test('asks where to when its folder is gone, and makes that again', async ({ page }) => {
    await seedTree(page, DEEP);
    await open(page, '/t/demo/boards?folder=pg');
    await remove(page, 'Replication', 'Delete');
    await remove(page, 'Postgres', 'Delete folder');
    await toDeleted(page);
    await expect(row(page, 'Replication')).toContainText('Folder is gone');
    await row(page, 'Replication').getByRole('button', { name: 'Bring back…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Bring back “Replication”' });
    await expect(dialog.getByRole('treeitem', { name: 'Infrastructure' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await dialog.getByText('Make the folder “Postgres” again in Infrastructure').click();
    await dialog.getByRole('button', { name: 'Bring back' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row(page, 'Replication')).toContainText('Back in');
    await expect(row(page, 'Replication')).toContainText('Shared / Infrastructure / Postgres');
  });

  for (const theme of ['dark', 'light'] as const)
    for (const width of [1440, 390])
      test(`reads well for everyone: ${theme}, ${String(width)} px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await seedTree(page, DEEP, [], theme);
        await open(page, '/t/demo/boards?folder=pg');
        await remove(page, 'Replication', 'Delete');
        await remove(page, 'Postgres', 'Delete folder');
        await toDeleted(page);
        const ask = row(page, 'Replication').getByRole('button', { name: 'Bring back…' });
        await expect(ask).toBeInViewport({ ratio: 1 });
        await animationsDone(page);
        const check = async (of: string): Promise<void> => {
          const r = await new AxeBuilder({ page }).include(of).withTags(TAGS).analyze();
          expect(r.violations.map((v) => v.id)).toEqual([]);
        };
        await check('main');
        const wider = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(wider).toBeLessThanOrEqual(0);
        await ask.click();
        await expect(page.getByRole('dialog').getByRole('tree')).toBeVisible();
        await animationsDone(page);
        await check('[role=dialog]');
      });

  for (const width of [500, 640, 768, 1024, 1280])
    test(`both pages fit at ${String(width)} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await seedTree(page, DEEP);
      await open(page, '/t/demo/boards?folder=pg');
      const fits = async (): Promise<void> => {
        const main = page.getByRole('main');
        const wider = await main.evaluate((m) => {
          const end = m.getBoundingClientRect().right;
          return [...m.querySelectorAll('button')]
            .filter((b) => b.getClientRects().length > 0 && b.getBoundingClientRect().right > end)
            .map((b) => b.textContent);
        });
        expect(wider).toEqual([]);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          ),
        ).toBeLessThanOrEqual(0);
      };
      await fits();
      await remove(page, 'Replication', 'Delete');
      await remove(page, 'Postgres', 'Delete folder');
      await toDeleted(page);
      await fits();
      // Where, when and by whom can be read whole. A name may end in “…”, as in every list.
      const cut = await row(page, 'Replication')
        .locator('td:not(:first-child)')
        .evaluateAll((cells) =>
          cells
            .flatMap((c) => [c, ...c.querySelectorAll<HTMLElement>('span, a')])
            .filter((c) => c.clientWidth === 0 || c.scrollWidth > c.clientWidth + 1)
            .filter((c) => c.textContent !== '' && getComputedStyle(c).display !== 'inline')
            .map((c) => c.textContent),
        );
      expect(cut).toEqual([]);
      for (const text of ['Folder is gone', 'Nov 2026', 'Ada Admin'])
        await expect(row(page, 'Replication').getByText(text)).toBeInViewport({ ratio: 1 });
    });

  for (const width of [390, 500, 640, 768, 1024, 1280])
    test(`long names fit too, beside their picture, at ${String(width)} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      const long = 'Service overview of everything we look after for the other teams';
      const around = 'Platform team weekly reviews and reports';
      await seedTree(page, {
        folders: [
          ['around', around],
          ['gone', 'Services we look after for other teams', 'around'],
        ],
        boards: [
          ['l-1', long, 'gone'],
          ['l-2', 'Service overview', 'around'],
        ],
      });
      await open(page, '/t/demo/boards?folder=gone');
      const wider = (): Promise<number> =>
        page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
      expect(await wider()).toBeLessThanOrEqual(0);
      await remove(page, long, 'Delete');
      await remove(page, 'Services we look after for other teams', 'Delete folder');
      await remove(page, 'Service overview', 'Delete');
      await toDeleted(page);
      await expect(row(page, long)).toContainText('Folder is gone');
      // The stub has one person; a name of 60 characters with nowhere to break is the worst.
      const main = page.getByRole('main');
      await main.getByText('Ada Admin').evaluateAll((cells) => {
        for (const c of cells) c.textContent = 'A'.repeat(60);
      });
      expect(await wider()).toBeLessThanOrEqual(0);
      const seen = await main.getByRole('table').evaluate((t) => {
        const end = t.getBoundingClientRect().right;
        return [...t.querySelectorAll('tbody tr')].map((r) => {
          const name = r.querySelector('a');
          const a = name?.previousElementSibling?.getBoundingClientRect();
          const b = name?.getBoundingClientRect();
          // The place too: its first words are beside its picture.
          const words = r.querySelectorAll('td:nth-child(2) [title] > *');
          const c = words[0]?.getBoundingClientRect();
          const d = words[1]?.getClientRects()[0];
          return {
            past: [...r.children].filter((c) => c.getBoundingClientRect().right > end + 1).length,
            isBeside: a !== undefined && b !== undefined && a.right <= b.left && a.bottom > b.top,
            isPlaceBeside:
              c !== undefined && d !== undefined && c.right <= d.left && c.bottom > d.top,
          };
        });
      });
      expect(seen).toEqual([
        { past: 0, isBeside: true, isPlaceBeside: true },
        { past: 0, isBeside: true, isPlaceBeside: true },
      ]);
    });

  for (const width of [390, 500, 640, 768, 1024])
    for (const search of [false, true])
      test(`the Boards page too says when and by whom at ${String(width)} px${search ? ', of a search' : ''}`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: 900 });
        await seedTree(page, DEEP);
        await open(page, `/t/demo/boards${search ? '?q=replication' : '?folder=pg'}`);
        await expect(row(page, 'Replication')).toContainText('Ada Admin');
        if (search)
          await expect(row(page, 'Replication')).toContainText('Infrastructure / Postgres');
        const cut = await row(page, 'Replication')
          .locator('td:not(:first-child, :last-child)')
          .evaluateAll((cells) =>
            cells
              .flatMap((c) => [c, ...c.querySelectorAll<HTMLElement>('span, a')])
              .filter((c) => c.textContent !== '' && getComputedStyle(c).display !== 'inline')
              .filter((c) => !c.matches('[aria-hidden]') && !c.textContent.startsWith(','))
              .filter((c) => c.clientWidth === 0 || c.scrollWidth > c.clientWidth + 1)
              .map((c) => c.textContent),
          );
        expect(cut).toEqual([]);
        for (const text of ['Nov 2026', 'Ada Admin'])
          await expect(row(page, 'Replication').getByText(text)).toBeInViewport({ ratio: 1 });
        // What stands below leaves its room to the name.
        const link = row(page, 'Replication').getByRole('link', { name: 'Replication' });
        expect(await link.evaluate((a) => a.scrollWidth - a.clientWidth)).toBeLessThanOrEqual(0);
        // Heads that are drawn stand beside each other.
        const over = await page
          .getByRole('main')
          .getByRole('columnheader')
          .evaluateAll(
            (heads) =>
              heads.filter((h) => h.clientWidth > 1 && h.scrollWidth > h.clientWidth).length,
          );
        expect(over).toBe(0);
      });
});

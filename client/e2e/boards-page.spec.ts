/**
 * `e2e:boards-page-folders` (#877 part 3): the Boards page with folders and search, a board's place in the
 * header, Move and Make a copy from the board itself. On the stub.
 */
import { expect, test, type Page } from '@playwright/test';
import { DEEP, many, seedTree, WAYS } from './boardTreeKit.ts';
import { animationsDone, open, T } from './helpers.ts';
import { seedSilences } from './silenceSeeds.ts';

const main = (page: Page) => page.getByRole('main');
const field = (page: Page) => main(page).getByRole('searchbox', { name: 'Search boards' });
const table = (page: Page, name: string) => page.getByRole('table', { name });
const crumbs = (page: Page) => page.getByRole('navigation', { name: 'Breadcrumb' });
const place = (page: Page) => page.getByRole('button', { name: 'Move or copy this board' });

test.describe('e2e:boards-page-folders', () => {
  test('type, arrow, Enter: a board five folders down, with its path', async ({ page }) => {
    await seedTree(page, DEEP);
    await open(page, '/t/demo/boards');
    await expect(table(page, 'Boards in Shared')).toBeVisible();
    await page.keyboard.type('consumer');
    await expect(field(page)).toBeFocused();
    await expect(field(page)).toHaveValue('consumer');
    const row = table(page, 'Boards and folders found').getByRole('row').nth(1);
    await expect(row).toContainText('Consumer lag by partition and group');
    await expect(row.getByRole('link').nth(1)).toHaveText(
      'Shared / Infrastructure / Kafka / Production / Europe west / Zone b, spare brokers kept warm',
    );
    await page.keyboard.press('ArrowDown');
    await expect(row.getByRole('link').first()).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/board\/k-1\?/);
  });

  test('a folder and a search survive a reload, and Back goes the same way', async ({ page }) => {
    await seedTree(page, many());
    await open(page, '/t/demo/boards');
    await table(page, 'Boards in Shared').getByRole('link', { name: 'Infrastructure' }).click();
    await table(page, 'Boards in Infrastructure').getByRole('link', { name: 'Databases' }).click();
    await expect(page).toHaveURL(/folder=db/);
    await page.reload();
    await expect(table(page, 'Boards in Databases').getByRole('row')).toHaveCount(16);
    await field(page).fill('slow');
    await expect(page).toHaveURL(/q=slow/);
    await page.reload();
    await expect(table(page, 'Boards and folders found').getByRole('row')).toHaveCount(6);
    await page.goBack();
    await expect(table(page, 'Boards in Infrastructure')).toBeVisible();
  });

  test('a long list keeps the row with the focus in view', async ({ page }) => {
    await seedTree(page, many());
    await open(page, '/t/demo/boards');
    await page.keyboard.type('overview');
    const rows = table(page, 'Boards and folders found').locator('tbody tr');
    await expect(rows).toHaveCount(26);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('End');
    await expect(rows.last().getByRole('link').first()).toBeFocused();
    await expect(rows.last()).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowUp');
    await expect(field(page)).toBeFocused();
    await expect(field(page)).toBeInViewport({ ratio: 1 });
  });

  test("from the board's own page: where it is, Move and Undo, and a copy", async ({ page }) => {
    await seedTree(page, DEEP);
    await open(page, '/t/demo/board/k-3');
    await expect(crumbs(page).getByRole('listitem')).toHaveText([/Boards/, /Infra/, /Kafka/]);
    await page.mouse.move(700, 500);
    await place(page).hover();
    await expect(page.getByRole('tooltip')).toHaveText('In Shared / Infrastructure / Kafka');
    await place(page).click();
    await page.getByRole('menuitem', { name: 'Move to…' }).click();
    await page.getByRole('dialog').getByRole('treeitem', { name: 'Shop' }).click();
    await page.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(crumbs(page).getByRole('listitem')).toHaveText([/Boards/, /Shop/]);
    await expect(place(page)).toBeFocused();
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(crumbs(page).getByRole('listitem')).toHaveText([/Boards/, /Infra/, /Kafka/]);

    await place(page).click();
    await page.getByRole('menuitem', { name: 'Make a copy…' }).click();
    const d = page.getByRole('dialog', { name: 'Make a copy of “Topics”' });
    await expect(d.getByRole('textbox', { name: 'Name' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { level: 1, name: 'Topics (copy)' })).toBeVisible();
    await crumbs(page).getByRole('link', { name: 'Kafka' }).click();
    await expect(table(page, 'Boards in Kafka').getByRole('link', { name: /^T/ })).toHaveText([
      'Throughput',
      'Topics',
      'Topics (copy)',
    ]);
  });

  for (const width of [640, 768, 900, 1024, 1280, 1440])
    test(`at ${String(width)} px a board’s name, star and folder button are in the header`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await seedTree(page, WAYS);
      for (const uid of ['w-0', 'w-1', 'w-2', 'w-4', 'w-9']) {
        await open(page, `/t/demo/board/${uid}`);
        await place(page).waitFor();
        await animationsDone(page);
        const seen = await page.evaluate(() => {
          const h1 = document.querySelector('header h1') as HTMLElement;
          const bar = (h1.parentElement as HTMLElement).getBoundingClientRect();
          const text = document.createRange();
          text.selectNodeContents(h1);
          const ends = [...(h1.parentElement as HTMLElement).querySelectorAll('h1, button, a')]
            .map((e) => e.getBoundingClientRect())
            .filter((r) => r.width > 0);
          return {
            shows: h1.clientWidth,
            needs: Math.ceil(text.getBoundingClientRect().width),
            out: ends.filter((r) => r.right > bar.right + 0.5 || r.left < bar.left - 0.5).length,
            buttons: ends.length,
            over: ends.some((r, i) => i > 0 && r.left < (ends[i - 1]?.right ?? 0) - 0.5),
          };
        });
        // At 640 px 48: the room kept for the page's scroll bar is out of the name.
        const least = width === 640 ? 48 : 56;
        expect(seen.shows, `${uid}: the name`).toBeGreaterThanOrEqual(
          Math.min(seen.needs, least) - 1,
        );
        expect(seen, uid).toMatchObject({ out: 0, over: false });
        await expect(page.getByRole('button', { name: 'Star board' })).toBeInViewport({ ratio: 1 });
        await expect(place(page)).toBeInViewport({ ratio: 1 });
        if (width === 768 && uid === 'w-4') {
          await expect(crumbs(page).getByRole('listitem')).toHaveCount(1);
          await crumbs(page).getByRole('button', { name: 'More folders' }).click();
          await expect(page.getByRole('menuitem')).toHaveText([
            'Boards',
            'Infrastructure',
            'Kafka',
            'Production',
            'Europe west',
          ]);
          await page.getByRole('menuitem', { name: 'Kafka' }).click();
          await expect(table(page, 'Boards in Kafka')).toBeVisible();
        }
      }
    });

  test('while something is silenced, the way there gives up its room to the mark', async ({
    page,
  }) => {
    const HOUR = 3_600_000;
    await seedTree(page, WAYS);
    await seedSilences(page, [
      {
        uid: 'x',
        scope: { rules: ['disk-full'] },
        schedule: { from: T - HOUR, until: T + 5 * HOUR },
        reason: 'Work',
      },
    ]);
    for (const width of [900, 1024, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      for (const uid of ['w-4', 'w-9']) {
        await open(page, `/t/demo/board/${uid}`);
        await place(page).waitFor();
        await page.locator('[data-silence-mark]').waitFor();
        await animationsDone(page);
        const at = `${uid} at ${String(width)} px`;
        const name = await page.locator('header h1').boundingBox();
        const button = await place(page).boundingBox();
        const mark = await page.locator('[data-silence-mark]').boundingBox();
        expect(name?.width, at).toBeGreaterThanOrEqual(47);
        expect((button?.x ?? 0) + (button?.width ?? 0), at).toBeLessThanOrEqual(mark?.x ?? 0);
        await expect(page.getByRole('button', { name: 'Star board' })).toBeInViewport({ ratio: 1 });
        await expect(place(page)).toBeInViewport({ ratio: 1 });
      }
    }
  });

  test('the mark of silences gives way to the name, the star and the folder button', async ({
    page,
  }) => {
    const MIN = 60_000;
    await seedTree(page, WAYS);
    await seedSilences(page, [
      {
        uid: 'x',
        scope: { rules: ['disk-full'] },
        schedule: { from: T - 52 * MIN, until: T + 8 * MIN },
        reason: 'Disk is being replaced',
      },
    ]);
    const mark = page.locator('[data-silence-mark]');
    const more = mark.getByRole('button', { name: '+1 hour: Disk is being replaced' });
    for (const [width, step] of [
      [1440, 'all'],
      [1100, 'time'],
      [900, 'bell'],
      [768, 'bell'],
      [390, 'bell'],
    ] as const) {
      await page.setViewportSize({ width, height: 800 });
      for (const uid of ['w-0', 'w-9']) {
        await open(page, `/t/demo/board/${uid}`);
        await place(page).waitFor();
        await mark.waitFor();
        await animationsDone(page);
        const at = `${uid} at ${String(width)} px`;
        const seen = await page.evaluate(() => {
          const h1 = document.querySelector('header h1') as HTMLElement;
          const bar = (h1.parentElement as HTMLElement).getBoundingClientRect();
          return {
            shows: h1.clientWidth,
            needs: h1.scrollWidth,
            out: [
              ...(h1.parentElement as HTMLElement).querySelectorAll(
                'h1, h1 ~ button, h1 ~ * button',
              ),
            ]
              .map((e) => e.getBoundingClientRect())
              .filter((r) => r.width > 0 && (r.right > bar.right + 0.5 || r.left < bar.left - 0.5))
              .length,
          };
        });
        expect(seen.out, at).toBe(0);
        expect(seen.shows, `${at}: the name`).toBeGreaterThanOrEqual(Math.min(seen.needs, 56) - 1);
        await expect(page.getByRole('button', { name: 'Star board' })).toBeInViewport({ ratio: 1 });
        await expect(place(page)).toBeInViewport({ ratio: 1 });
        // Never gone; and whatever it shows, it says all of it.
        const link = mark.getByRole('link', { name: '1 silence now' });
        await expect(link).toBeInViewport({ ratio: 1 });
        await expect(mark).toHaveAttribute('data-room', step);
        await expect(more).toHaveCount(step === 'all' ? 1 : 0);
        await expect(mark).toContainText('1 ends in 8 min');
        if (step === 'bell') await expect(mark.locator('[data-brief]')).toHaveText('8 min');
      }
    }
    await page.setViewportSize({ width: 900, height: 800 });
    await mark.getByRole('link').focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('tooltip')).toContainText('Disk is being replaced: ');
    await expect(page.getByRole('tooltip')).toContainText('8 min left');
  });

  test('a search shows where a folder is without a gap', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedTree(page, WAYS);
    await open(page, '/t/demo/boards');
    await field(page).fill('topics');
    const gaps = (): Promise<number[]> =>
      main(page)
        .getByRole('table')
        .evaluate((t) =>
          [...t.querySelectorAll('tbody td:nth-child(2) a')].flatMap((a) => {
            const [lead, last] = [...a.querySelectorAll(':scope > span')].slice(-2);
            if (lead === undefined || last === undefined || !lead.textContent.endsWith(' / '))
              return [];
            const text = document.createRange();
            text.selectNodeContents(lead);
            return [last.getBoundingClientRect().left - text.getBoundingClientRect().right];
          }),
        );
    await expect.poll(async () => (await gaps()).length).toBeGreaterThan(1);
    for (const gap of await gaps()) expect(gap).toBeLessThan(1);
  });

  test('the menu of a folder in the tree shows it on the page', async ({ page }) => {
    await seedTree(page, DEEP);
    await open(page, '/t/demo/admin');
    const nav = page.getByRole('navigation', { name: 'Main' });
    await nav.getByRole('treeitem', { name: 'Shop' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Show on the Boards page' }).click();
    await expect(table(page, 'Boards in Shop').getByRole('row')).toHaveCount(3);
  });

  test.describe('on a phone', () => {
    // With a finger no room is kept for a scroll bar.
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
    test('nothing is wider than the screen, and each target is large enough', async ({ page }) => {
      await seedTree(page, DEEP);
      const fits = async (what: string): Promise<void> => {
        await animationsDone(page);
        const w = await page.evaluate(() => document.documentElement.scrollWidth);
        expect(w, what).toBe(390);
        const small = await page
          .locator('main a:visible, main button:visible, header a:visible, header button:visible')
          .evaluateAll((all) =>
            all
              .map((e) => [e.textContent, e.getBoundingClientRect()] as const)
              .filter(([, b]) => b.height < 23.5 || b.right > 390.5)
              .map(([text]) => text),
          );
        expect(small, what).toEqual([]);
      };
      await open(page, '/t/demo/boards?folder=zone');
      await expect(table(page, 'Boards in Zone b, spare brokers kept warm')).toBeVisible();
      await fits('five folders deep');
      await field(page).fill('to');
      await expect(table(page, 'Boards and folders found')).toBeVisible();
      await fits('a search');
      await open(page, '/t/demo/board/k-1');
      // Of the way here only the last folder.
      await expect(crumbs(page).getByRole('link')).toHaveText(['Zone b, spare brokers kept warm']);
      await expect(place(page)).toBeInViewport({ ratio: 1 });
      await fits('a board');
    });
  });
});

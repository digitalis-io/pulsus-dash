/**
 * Rows of the board tree dragged by the mouse, and the filter (#877 part 2, IA-021, IA-029), on the stub:
 * `e2e:board-tree-drag`, `e2e:board-tree-filter`. Chromium only (`chromiumOnly`).
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  AREAS,
  currentRows,
  DEEP,
  dragOver,
  dragTo,
  filterFor,
  flat,
  item,
  menu,
  openTree,
  rowOf,
  seedTree,
  startDrag,
  tree,
} from './boardTreeKit.ts';
import { dropTreeLabels } from './helpers.ts';

const area = (page: Page): Locator => page.locator('[data-tree-area]');
const status = (page: Page): Locator => page.locator('[data-tree-note] [role="status"]');
const scrolled = (page: Page): Promise<number> => area(page).evaluate((a) => a.scrollTop);
/** What lies below the tree. */
const metricsTop = async (page: Page): Promise<number> =>
  (await menu(page).getByRole('link', { name: 'PromQL metrics' }).boundingBox())?.y ?? Number.NaN;

test.describe('e2e:board-tree-drag', () => {
  test('a drop, Undo; a click stays a click, and nothing navigates', async ({ page }) => {
    await seedTree(page, DEEP);
    await openTree(page, '/t/demo/admin');
    await dragTo(page, 'Release health', rowOf(page, 'Shop'));
    await expect(status(page)).toHaveText('Moved “Release health” to Shop');
    await expect(item(page, 'Release health')).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe('/t/demo/admin');
    // The folder has the focus of the row that went into it.
    await expect(item(page, 'Shop')).toBeFocused();
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(status(page)).toHaveText('Moved “Release health” back to Shared');
    await expect(item(page, 'Release health')).toHaveAttribute('aria-level', '2');
    await rowOf(page, 'Release health').click();
    await expect.poll(() => currentRows(page)).toEqual(['row Release health']);
    expect(new URL(page.url()).pathname).toBe('/t/demo/board/t-1');
  });

  test('a closed folder opens under the drag; Escape puts all back', async ({ page }) => {
    await seedTree(page, DEEP);
    await openTree(page, '/t/demo/admin');
    const metrics = await metricsTop(page);
    await startDrag(page, 'Service health');
    await expect(item(page, 'Service health')).toHaveAttribute('data-dragged', '');
    await dragOver(page, rowOf(page, 'Infrastructure'));
    await expect(item(page, 'Infrastructure')).toHaveAttribute('data-drop', '');
    await expect(item(page, 'Kafka')).toBeVisible();
    await dragOver(page, rowOf(page, 'Kafka'));
    await expect(item(page, 'Production')).toBeVisible();
    await expect(item(page, 'Kafka')).toHaveAttribute('data-drop', '');
    await expect(item(page, 'Infrastructure')).not.toHaveAttribute('data-drop', '');
    expect(await metricsTop(page)).toBeGreaterThanOrEqual(metrics);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect(page.locator('[data-dragged], [data-drop]')).toHaveCount(0);
    await expect(item(page, 'Kafka')).toHaveCount(0);
    await expect(item(page, 'Service health')).toHaveAttribute('aria-level', '2');
    await expect(status(page)).toHaveText('');
  });

  test('a folder into itself or what it holds: no drop, and the reason', async ({ page }) => {
    await seedTree(page, DEEP, ['infra', 'kafka']);
    await openTree(page, '/t/demo/admin');
    await startDrag(page, 'Infrastructure');
    await dragOver(page, rowOf(page, 'Postgres'));
    await expect(page.getByRole('tooltip')).toHaveText('Inside it');
    await page.mouse.up();
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    await expect(item(page, 'Infrastructure')).toHaveAttribute('aria-level', '2');
    await expect(status(page)).toHaveText('');
    // The next press is a click again.
    await rowOf(page, 'Kafka').click();
    await expect(item(page, 'Kafka')).toHaveAttribute('aria-expanded', 'false');
  });

  test('near an edge the list scrolls, and what stays at its edges stays', async ({ page }) => {
    await seedTree(page, flat(40));
    await openTree(page, '/t/demo/admin');
    const metrics = await metricsTop(page);
    const pin = page.locator('[data-tree-pin]');
    const edge = await pin.boundingBox();
    if (edge === null) throw new Error('no stand-in');
    await startDrag(page, 'Board 001');
    await page.mouse.move(edge.x + 60, edge.y - 8, { steps: 4 });
    await expect.poll(() => scrolled(page)).toBeGreaterThan(150);
    expect(await pin.boundingBox()).toEqual(edge);
    // On the stand-in itself it stops.
    await page.mouse.move(edge.x + 60, edge.y + 14);
    await expect(pin).toHaveAttribute('data-drop', '');
    const at = await scrolled(page);
    await page.waitForTimeout(300);
    expect(await scrolled(page)).toBe(at);
    // So it does on Shared's row, though the browser would scroll there.
    await dragOver(page, rowOf(page, 'Shared'));
    await page.waitForTimeout(300);
    const top = await scrolled(page);
    await page.waitForTimeout(300);
    expect(await scrolled(page)).toBe(top);
    expect(await metricsTop(page)).toBe(metrics);
    await page.mouse.move(edge.x + 60, edge.y + 14);
    await page.mouse.up();
    await expect(status(page)).toHaveText('Moved “Board 001” to Personal');
    await expect(item(page, 'Personal').getByRole('treeitem', { name: 'Board 001' })).toBeFocused();
  });

  test('a private board is shared by a press, not by a drop; so by Undo', async ({ page }) => {
    await seedTree(page, { ...AREAS, private: true });
    await openTree(page, '/t/demo/admin');
    await dragTo(page, 'Drafts', rowOf(page, 'Shop'));
    const dialog = page.getByRole('dialog', { name: 'Move “Drafts”' });
    await expect(dialog).toContainText('Everyone in the organisation will see its board.');
    await expect(dialog.getByRole('treeitem', { name: 'Shop' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(item(page, 'Personal').getByRole('treeitem', { name: 'Drafts' })).toBeVisible();

    // The other way the server asks, and the board stays until the answer.
    await dragTo(page, 'Release health', rowOf(page, 'Personal'));
    const ask = page.getByRole('dialog', { name: 'Move “Release health” to Personal?' });
    await expect(ask).toContainText('Other people can no longer open it.');
    // A press too soon answers nothing, and the next one does.
    // What others lose is read first.
    await expect(
      ask.getByRole('status').filter({ hasText: 'can no longer open it' }),
    ).toBeFocused();
    const go = ask.getByRole('button', { name: 'Move to Personal' });
    // In one step: a click from here could come late, and then it counts.
    await go.evaluate((b: HTMLButtonElement) => {
      if (b.disabled) b.click();
    });
    await expect(go).toBeEnabled();
    await go.click();
    await expect(status(page)).toHaveText('Moved “Release health” to Personal');
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(page.getByRole('dialog', { name: 'Move “Release health”' })).toContainText(
      'Everyone in the organisation will see it.',
    );
    await expect(
      item(page, 'Personal').getByRole('treeitem', { name: 'Release health' }),
    ).toHaveCount(1);
  });
});

test.describe('e2e:board-tree-filter', () => {
  test('finds by any part of a name in closed folders; Escape brings the tree back', async ({
    page,
  }) => {
    await seedTree(page, DEEP, ['shop']);
    await openTree(page, '/t/demo/admin');
    const metrics = await metricsTop(page);
    const rows = await tree(page).getByRole('treeitem').count();
    const field = await filterFor(page, 'PARTITION');
    await expect(item(page, 'Consumer lag by partition and group')).toBeVisible();
    for (const name of ['Infrastructure', 'Kafka', 'Production', 'Europe west'])
      await expect(item(page, name)).toHaveAttribute('aria-expanded', 'true');
    await expect(rowOf(page, 'Consumer lag by partition and group').locator('mark')).toHaveText(
      'partition',
    );
    await expect(item(page, 'Shop')).toHaveCount(0);
    await field.press('Escape');
    await expect(tree(page).getByRole('treeitem')).toHaveCount(rows);
    await expect(menu(page).getByRole('button', { name: 'Filter boards' })).toBeFocused();
    expect(await metricsTop(page)).toBe(metrics);
    await (await filterFor(page, 'partition')).press('Enter');
    await expect.poll(() => new URL(page.url()).pathname).toBe('/t/demo/board/k-1');
    await expect.poll(() => currentRows(page)).toEqual(['row Consumer lag by partition and group']);
  });

  test('a match is dragged to where it belongs', async ({ page }) => {
    await seedTree(page, AREAS);
    await openTree(page, '/t/demo/admin');
    await filterFor(page, 'topics');
    await dragTo(page, 'Topics', rowOf(page, 'Personal'));
    await expect(status(page)).toHaveText('Moved “Topics” to Personal');
    await expect(item(page, 'Personal').getByRole('treeitem', { name: 'Topics' })).toBeVisible();
  });

  for (const theme of ['dark', 'light'] as const)
    test(`${theme}: axe finds nothing in the matches, nor during a drag`, async ({ page }) => {
      await seedTree(page, DEEP, [], theme);
      await openTree(page, '/t/demo/admin');
      const check = async (): Promise<void> => {
        await page.waitForTimeout(400);
        const r = await new AxeBuilder({ page }).include('aside').analyze();
        dropTreeLabels(r.violations);
        const left = r.violations.filter((v) => v.nodes.length > 0);
        expect(left.map((v) => `${v.id} ${v.nodes.map((n) => n.html).join()}`)).toEqual([]);
      };
      await filterFor(page, 'health');
      await expect(rowOf(page, 'Release health').locator('mark')).toBeVisible();
      await check();
      await page.keyboard.press('Escape');
      await startDrag(page, 'Release health');
      await dragOver(page, rowOf(page, 'Shop'));
      await expect(item(page, 'Shop')).toHaveAttribute('data-drop', '');
      await page.mouse.up();
      await expect(status(page)).toHaveText('Moved “Release health” to Shop');
      await check();
    });
});

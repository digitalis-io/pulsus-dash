/**
 * `e2e:import` (#888 part B; SRF-025, IA-029), on the stub and through the BFF with its database: the ways in,
 * the whole import with the keyboard, Undo, a large and a hostile file, and axe in both themes. Chromium only.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { deleteBoard } from './boardApi.ts';
import { AREAS, item, rowOf, seedTree, tree } from './boardTreeKit.ts';
import { open } from './helpers.ts';
import { addFiles, CHECKOUT, file, FILES, importDialog, importReady } from './importFiles.ts';

const press = (page: Page, name: string | RegExp) =>
  importDialog(page).getByRole('button', { name }).click();
const option = (page: Page, name: RegExp) => importDialog(page).getByRole('option', { name });

test.describe('e2e:import', () => {
  test('is offered wherever a board is made, with the folder of the row', async ({ page }) => {
    await seedTree(page, AREAS);
    await open(page, '/t/demo/boards');
    await tree(page).waitFor();
    const into = (name: string) =>
      importDialog(page).getByRole('button', { name: `${name} Into`, exact: true });
    const away = async (): Promise<void> => {
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    };
    await page.getByRole('button', { name: 'New board or folder' }).click();
    await page.getByRole('menuitem', { name: 'Import dashboards…' }).click();
    await importReady(page);
    await expect(into('Shared')).toBeVisible();
    await away();
    await rowOf(page, 'Infrastructure').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Import dashboards here…' }).click();
    await importReady(page);
    await expect(into('Infrastructure')).toBeVisible();
    await away();
    await expect(item(page, 'Infrastructure')).toBeFocused();
    await page.getByRole('main').getByRole('button', { name: 'Import dashboards…' }).click();
    await importReady(page);
    await away();
    await page.getByRole('main').getByRole('button', { name: 'New board' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Import it' }).click();
    await importReady(page);
  });

  test('a file dropped on the Boards page opens it', async ({ page }) => {
    await open(page, '/t/demo/boards');
    const data = await page.evaluateHandle((text) => {
      const d = new DataTransfer();
      d.items.add(new File([text], 'checkout.json', { type: 'application/json' }));
      return d;
    }, JSON.stringify(CHECKOUT));
    // On the empty part of the page, then, with the dialog's code there, a second time: each file is taken once.
    for (let i = 0; i < 2; i++) {
      const target = page.locator('main');
      await target.dispatchEvent('dragover', { dataTransfer: data });
      await target.dispatchEvent('drop', { dataTransfer: data });
      await expect(option(page, /^Checkout 7 panels/)).toBeVisible();
      await expect(importDialog(page).getByRole('option')).toHaveCount(1);
      await page.keyboard.press('Escape');
      await press(page, 'Close');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
  });

  test('keyboard only: look, import, Undo; the report later', async ({ page }) => {
    await open(page, '/t/demo/boards');
    await page.getByRole('main').getByRole('button', { name: 'Import dashboards…' }).focus();
    await page.keyboard.press('Enter');
    const d = await importReady(page);
    await addFiles(page);
    await expect(d.getByText('2 dashboards, 9 panels')).toBeVisible();
    const list = d.getByRole('listbox');
    for (let i = 0; i < 12 && !(await list.evaluate((e) => e === document.activeElement)); i++)
      await page.keyboard.press('Tab');
    await expect(list).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(d.getByRole('region', { name: 'What becomes of Checkout' })).toBeFocused();
    // A file's markup is a text.
    await expect(d.getByText('<b>Pods</b>', { exact: true }).first()).toBeAttached();
    await d.getByRole('button', { name: 'Import 2 boards' }).focus();
    await page.keyboard.press('Enter');
    await expect(d.getByText('2 imported')).toBeVisible();
    await expect(item(page, 'Shop')).toBeAttached();
    await d.getByRole('button', { name: 'Undo import' }).focus();
    await page.keyboard.press('Enter');
    await expect(d.getByText('This deletes 2 boards and 2 folders.')).toBeVisible();
    await d.getByRole('button', { name: 'Take back' }).focus();
    await page.keyboard.press('Enter');
    await expect(d.getByText('Taken back: 2 boards and 2 folders.')).toBeVisible();
    await expect(item(page, 'Shop')).toHaveCount(0);

    await option(page, /^Checkout/).click();
    await page.keyboard.press('Space');
    await press(page, 'Import 1 board');
    await expect(option(page, /^Checkout Imported/)).toBeVisible();
    await press(page, 'Done');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await item(page, 'Shop').focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowDown');
    await expect(item(page, 'Checkout')).toBeFocused();
    await page.keyboard.press('Shift+F10');
    await page.getByRole('menuitem', { name: 'Import report' }).click();
    await expect(page.getByText(/^Imported from checkout\.json on/)).toBeVisible();
  });

  test('on a narrow window the focus goes to the report and back to the list', async ({ page }) => {
    await page.setViewportSize({ width: 400, height: 760 });
    await open(page, '/t/demo/boards');
    await page.getByRole('main').getByRole('button', { name: 'Import dashboards…' }).click();
    const d = await importReady(page);
    await addFiles(page);
    await option(page, /^Queues/).click();
    await expect(d.getByRole('region', { name: 'What becomes of Queues' })).toBeFocused();
    await expect(d.getByRole('listbox')).toBeHidden();
    await press(page, 'All dashboards');
    await expect(d.getByRole('listbox')).toBeFocused();
  });

  test('a file of the largest size doesn’t hold up the page', async ({ page }) => {
    await open(page, '/t/demo/boards');
    await page.getByRole('main').getByRole('button', { name: 'Import dashboards…' }).click();
    await importReady(page);
    const panels = Array.from({ length: 900 }, (_, i) => ({
      ...(CHECKOUT['dashboard'] as { panels: Record<string, unknown>[] }).panels[4],
      id: i + 1,
      title: `Panel ${String(i)}`,
      description: 'x'.repeat(7_000),
      gridPos: { x: (i % 2) * 12, y: Math.floor(i / 2) * 8, w: 12, h: 8 },
    }));
    const big = { uid: 'big', title: 'Big', schemaVersion: 39, panels };
    await page.evaluate(() => {
      const w = globalThis as unknown as { longest: number };
      w.longest = 0;
      let last = performance.now();
      const tick = (): void => {
        const now = performance.now();
        w.longest = w.longest < 0 ? 0 : Math.max(w.longest, now - last);
        last = now;
        setTimeout(tick, 0);
      };
      tick();
    });
    // From the moment the files are there: that the test hands them over takes the page a while too.
    await page.evaluate(() => {
      document.addEventListener(
        'change',
        () => {
          (globalThis as unknown as { longest: number }).longest = -1;
        },
        { capture: true, once: true },
      );
    });
    await addFiles(page, [
      file('big.json', big),
      file('deep.json', '['.repeat(200_000)),
      file('huge.json', ' '.repeat(8 * 1024 * 1024 + 1)),
      ...FILES,
    ]);
    await expect(option(page, /^deep\.json The file is nested too deeply/)).toBeVisible();
    await expect(option(page, /^huge\.json The file is too large/)).toBeVisible();
    await expect(option(page, /^Big/).first()).toBeVisible();
    // With room for a busy machine: on the page's own thread the conversion takes seconds.
    const longest = await page.evaluate(
      () => (globalThis as unknown as { longest: number }).longest,
    );
    test.info().annotations.push({ type: 'longest task, ms', description: String(longest) });
    expect(longest).toBeLessThan(500);
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`axe ${theme}`, async ({ page }) => {
      await seedTree(page, AREAS, [], theme);
      await open(page, '/t/demo/boards');
      const axe = async (): Promise<void> => {
        await page.evaluate(() => {
          document.getAnimations().forEach((a) => {
            a.finish();
          });
        });
        const { violations } = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
        expect(violations.map((v) => `${v.id}: ${v.nodes[0]?.html ?? ''}`)).toEqual([]);
      };
      await page.getByRole('main').getByRole('button', { name: 'Import dashboards…' }).click();
      await importReady(page);
      await axe();
      await addFiles(page);
      await axe();
      await press(page, 'Import 2 boards');
      await expect(option(page, /^Queues Imported/)).toBeVisible();
      await axe();
    });
  }
});

test.describe('e2e:import-http', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  test('through the server: import, again, replace, an edited board, Undo', async ({
    page,
    request,
  }) => {
    const id = crypto.randomUUID().slice(0, 8);
    const named = (expr: string) => ({
      meta: { folderTitle: `Shop ${id}` },
      dashboard: {
        ...(CHECKOUT['dashboard'] as Record<string, unknown>),
        uid: `checkout-${id}`,
        title: `Checkout ${id}`,
        tags: [expr],
      },
    });
    const show = async (v: unknown): Promise<void> => {
      await page.goto('/t/demo/boards');
      await page.getByRole('main').getByRole('button', { name: 'Import dashboards…' }).click();
      await importReady(page);
      await addFiles(page, [file('checkout.json', v)]);
    };
    const API = '/api/dash/v1';
    const boards = async (): Promise<{ uid: string; title: string; version: number }[]> => {
      const r = await request.get(`${API}/boards?q=${id}`);
      return ((await r.json()) as { items: { uid: string; title: string; version: number }[] })
        .items;
    };
    await show(named('one'));
    await press(page, 'Import 1 board');
    await expect(option(page, /Imported$/)).toBeVisible();
    const uid = (await boards())[0]?.uid ?? '';
    try {
      await show(named('two'));
      await expect(option(page, /Imported before$/)).toHaveAttribute('aria-checked', 'false');
      await expect(importDialog(page).getByText(/The file has changed since\./)).toBeVisible();
      await importDialog(page).getByRole('radio', { name: 'Replace' }).click();
      await press(page, 'Import 1 board');
      await expect(option(page, /Replaced$/)).toBeVisible();
      expect((await boards()).map((b) => b.version)).toEqual([2]);

      const head = (await (await request.get(`${API}/boards/${uid}`)).json()) as {
        etag: string;
        spec: Record<string, unknown>;
      };
      const saved = await request.put(`${API}/boards/${uid}`, {
        headers: { 'If-Match': `"${head.etag}"` },
        data: { spec: { ...head.spec, tags: ['mine'] } },
      });
      expect(saved.status()).toBe(200);
      await show(named('three'));
      await expect(option(page, /changed since$/)).toBeVisible();
      await expect(importDialog(page).getByRole('radio', { name: 'Replace' })).toBeDisabled();
      await importDialog(page).getByRole('radio', { name: 'Import again' }).click();
      await press(page, 'Import 1 board');
      await expect(option(page, /Imported$/)).toBeVisible();
      expect((await boards()).map((b) => b.title).sort()).toEqual([
        `Checkout ${id}`,
        `Checkout ${id} (2)`,
      ]);
      await press(page, 'Undo import');
      await press(page, 'Take back');
      await expect(importDialog(page).getByText('Taken back: 1 board.')).toBeVisible();
      expect((await boards()).map((b) => b.version)).toEqual([3]);
    } finally {
      for (const b of await boards()) await deleteBoard(request, b.uid);
      const t = (await (await request.get(`${API}/board-tree`)).json()) as {
        folders: { uid: string; title: string }[];
      };
      for (const f of t.folders.filter((x) => x.title.includes(id)))
        await request.delete(`${API}/folders/${f.uid}`);
    }
  });
});

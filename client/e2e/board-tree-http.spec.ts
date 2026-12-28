/**
 * `e2e:board-tree-http` (#877): folders through the BFF and PostgreSQL. A board keeps its link and
 * its star when it moves and when its folder is deleted, and another browser sees the change once it
 * has the focus again. Chromium only (`chromiumOnly`).
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { dragTo, item, menu, openTree, rowOf, tree } from './boardTreeKit.ts';

const API = '/api/dash/v1';

test.describe('e2e:board-tree-http', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  let uid: string | null = null;
  const made: string[] = [];
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
    for (const f of made.splice(0).reverse()) await request.delete(`${API}/folders/${f}`);
  });

  const newFolder = async (page: Page, name: string, inside?: string): Promise<void> => {
    if (inside === undefined) {
      await page.getByRole('button', { name: 'New board or folder' }).click();
      await page.getByRole('menuitem', { name: 'New folder' }).click();
    } else {
      await rowOf(page, inside).click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'New folder here' }).click();
    }
    await page.getByRole('dialog').getByRole('textbox', { name: 'Name' }).fill(name);
    const answer = page.waitForResponse(
      (r) => r.url().endsWith('/folders') && r.request().method() === 'POST',
    );
    await page.keyboard.press('Enter');
    made.push(((await (await answer).json()) as { uid: string }).uid);
    await expect(item(page, name)).toBeFocused();
  };

  test('three levels, a move, a delete in the middle, a second browser', async ({
    page,
    request,
    browser,
  }) => {
    const id = crypto.randomUUID().slice(0, 8);
    const [top, mid, low, title] = [`Top ${id}`, `Mid ${id}`, `Low ${id}`, `Lag ${id}`];
    uid = await createBoard(request, title, []);
    expect((await request.put(`${API}/me/starred-boards/${uid}`)).ok()).toBe(true);
    await page.goto('/t/demo/boards');
    await tree(page).waitFor();
    await newFolder(page, top);
    await newFolder(page, mid, top);
    await newFolder(page, low, mid);

    const other = await browser.newPage({ baseURL: HTTP_BFF });
    await other.goto('/t/demo/boards');
    await expect(item(other, title)).toHaveAttribute('aria-level', '2');

    await rowOf(page, title).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Move to…' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('treeitem', { name: mid }).click();
    await dialog.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(item(page, title)).toHaveAttribute('aria-level', '4');

    await page.reload();
    await expect(item(page, title)).toHaveAttribute('aria-level', '4');
    await rowOf(page, mid).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Delete…' }).click();
    await expect(dialog).toContainText(`Its 1 board and 1 folder move to “${top}”.`);
    await dialog.getByRole('button', { name: 'Delete folder' }).click();
    await expect(item(page, mid)).toHaveCount(0);
    await expect(item(page, title)).toHaveAttribute('aria-level', '3');
    await expect(item(page, low)).toHaveAttribute('aria-level', '3');

    // The other browser reads again once it has the focus.
    await other.evaluate(() => {
      window.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(item(other, title)).toHaveCount(0, { timeout: 45_000 });
    await rowOf(other, top).click();
    await expect(item(other, title)).toHaveAttribute('aria-level', '3');
    await other.close();

    await page.goto(`/t/demo/board/${uid}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);
    await expect(page.getByRole('button', { name: 'Star board' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const starred = menu(page)
      .getByRole('heading', { name: 'Starred' })
      .locator('xpath=following-sibling::ul[1]');
    await expect(starred.getByRole('link', { name: title })).toBeVisible();
  });

  test('a drop is kept; one that the server refuses puts the row back, with the reason', async ({
    page,
    request,
  }) => {
    const id = crypto.randomUUID().slice(0, 8);
    const [from, to] = [`From ${id}`, `To ${id}`];
    const make = async (title: string, parent: string): Promise<string> => {
      const answer = await request.post(`${API}/folders`, { data: { title, parent } });
      const folder = ((await answer.json()) as { uid: string }).uid;
      made.push(folder);
      return folder;
    };
    await make(from, 'root');
    const target = await make(to, 'root');
    uid = await createBoard(request, `Lag ${id}`, []);
    await openTree(page, '/t/demo/admin');
    await dragTo(page, `Lag ${id}`, rowOf(page, from));
    const status = page.locator('[data-tree-note] [role="status"]');
    await expect(status).toHaveText(`Moved “Lag ${id}” to ${from}`);
    await page.reload();
    await rowOf(page, from).click();
    await expect(item(page, `Lag ${id}`)).toHaveAttribute('aria-level', '3');
    // Someone else makes a folder of the same name there: this page doesn't know it yet.
    await make(from, target);
    await dragTo(page, from, rowOf(page, to));
    await expect(status).toHaveText(
      `“${from}” was not moved. “${to}” already has a folder with this name`,
    );
    await expect(item(page, from).first()).toHaveAttribute('aria-level', '2');
    await expect(page.getByRole('button', { name: 'Undo' })).toHaveCount(0);
  });

  test('what everyone would see: the server’s number wants a press of its own, also after a double click', async ({
    page,
    request,
  }) => {
    const title = `Drafts ${crypto.randomUUID().slice(0, 8)}`;
    const answer = await request.post(`${API}/folders`, { data: { title, parent: 'personal' } });
    const folder = ((await answer.json()) as { uid: string }).uid;
    made.push(folder);
    // As with sign-in on, where this page's tree is older than what the server counts.
    await page.route(`**${API}/board-tree`, async (route) => {
      const tree = await route.fetch();
      const body = (await tree.json()) as object;
      await route.fulfill({ response: tree, json: { ...body, private: true } });
    });
    const sent: unknown[] = [];
    await page.route(`**${API}/folders/${folder}`, async (route) => {
      sent.push(route.request().postDataJSON());
      if (sent.length > 1) return route.continue();
      const hint = { reason: 'share' };
      const error = { code: 'conflict', message: 'the move shows boards to everyone', hint };
      return route.fulfill({ status: 409, json: { error, boards: 2 } });
    });
    await openTree(page, '/t/demo/admin');
    await dragTo(page, title, rowOf(page, 'Shared'));
    const dialog = page.getByRole('dialog', { name: `Move “${title}”` });
    await expect(dialog).toContainText('Everyone in the organisation will see it.');
    const go = dialog.getByRole('button', { name: 'Move', exact: true });
    await go.dblclick();
    await expect(dialog).toContainText(
      'Not moved yet. Everyone in the organisation will see its 2',
    );
    await expect(go).toBeEnabled();
    expect(sent).toEqual([{ parent: 'root', shares: 0 }]);
    await go.click();
    await expect(dialog).toHaveCount(0);
    expect(sent.at(-1)).toEqual({ parent: 'root', shares: 2 });
    await expect(item(page, 'Shared').getByRole('treeitem', { name: title })).toHaveCount(1);
  });

  test('a board’s first query goes before the tree, however slow the board is', async ({
    page,
    request,
  }) => {
    uid = await createBoard(request, 'Slow board', [
      { id: 'p1', title: 'Up', text: 'up', grid: [0, 0, 12, 8] },
    ]);
    const asked: string[] = [];
    page.on('request', (r) => {
      const { pathname } = new URL(r.url());
      if (pathname.startsWith(`${API}/query/`)) asked.push('query');
      else if (pathname === `${API}/board-tree`) asked.push('tree');
      else if (/\/(?:BoardTree|TreeDialogs|BoardDialogs)-[^/]*$/.test(pathname))
        asked.push('files');
    });
    await page.route(`**${API}/boards/${uid}`, async (r) => {
      await new Promise((done) => setTimeout(done, 1500));
      await r.continue();
    });
    await page.goto(`/t/demo/board/${uid}`);
    await tree(page).waitFor();
    expect(asked[0]).toBe('query');
    expect(asked).toContain('tree');
    expect(asked).toContain('files');
  });
});

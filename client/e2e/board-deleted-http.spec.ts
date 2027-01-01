/**
 * `e2e:board-deleted-http` (SRF-092): deleted boards through the BFF and PostgreSQL: a board comes back with its versions at its
 * old link, one whose link is taken gets a new one, and one whose folder is gone goes where it is told to.
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, deleteBoard } from './boardApi.ts';

const row = (page: Page, name: string) => page.getByRole('row', { name: new RegExp(`^${name}`) });
const FOLDERS_API = '/api/dash/v1/folders';

test.describe('e2e:board-deleted-http', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });
  const boards: string[] = [];
  const folders: string[] = [];
  test.afterEach(async ({ request }) => {
    for (const uid of boards.splice(0)) await deleteBoard(request, uid);
    for (const uid of folders.splice(0).reverse()) await request.delete(`${FOLDERS_API}/${uid}`);
  });
  const folder = async (request: APIRequestContext, title: string, parent = 'root') => {
    const r = await request.post(FOLDERS_API, { data: { title, parent } });
    expect(r.status()).toBe(201);
    const { uid } = (await r.json()) as { uid: string };
    folders.push(uid);
    return uid;
  };
  const board = async (request: APIRequestContext, title: string, more: object = {}) => {
    const r = await request.post(BOARDS_API, {
      data: { spec: { title, panels: [], sections: [] }, ...more },
    });
    expect(r.status()).toBe(201);
    const { uid } = (await r.json()) as { uid: string };
    boards.push(uid);
    return uid;
  };

  test('a board comes back with its versions, and restores one of them', async ({
    page,
    request,
  }) => {
    const id = crypto.randomUUID().slice(0, 8);
    const uid = await board(request, `Hosts ${id}`);
    for (const [i, title] of [`Machines ${id}`, `Nodes ${id}`].entries()) {
      const r = await request.put(`${BOARDS_API}/${uid}`, {
        headers: { 'If-Match': `"${String(i + 1)}"` },
        data: { spec: { title, panels: [], sections: [] } },
      });
      expect(r.status()).toBe(200);
    }
    await deleteBoard(request, uid);
    await page.goto(`/t/demo/deleted-boards?q=${id}`);
    await row(page, `Nodes ${id}`).getByRole('button', { name: 'Bring back' }).click();
    await expect(row(page, `Nodes ${id}`)).toContainText('Back in');
    await row(page, `Nodes ${id}`).getByRole('button', { name: 'Open' }).click();
    await expect(page).toHaveURL(new RegExp(`/board/${uid}\\?`));
    await page.getByRole('button', { name: 'History', exact: true }).click();
    const first = page.locator('[data-version="1"]');
    await first.getByRole('button', { name: 'Restore version 1…' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Restore' }).click();
    await expect(page.locator('[data-version="4"]')).toContainText('Restored version 1');
    const now = (await (await request.get(`${BOARDS_API}/${uid}`)).json()) as { title: string };
    expect(now.title).toBe(`Hosts ${id}`);
  });

  test('a link that is taken, and a folder that is gone and made again', async ({
    page,
    request,
  }) => {
    const id = crypto.randomUUID().slice(0, 8);
    const shop = await folder(request, `Shop ${id}`);
    const ads = await folder(request, 'Ads', shop);
    const link = `link-${id}`;
    await deleteBoard(request, await board(request, `Old ${id}`, { uid: link }));
    await board(request, `New ${id}`, { uid: link });
    await deleteBoard(request, await board(request, `Campaigns ${id}`, { folder: ads }));
    expect((await request.delete(`${FOLDERS_API}/${ads}`)).ok()).toBe(true);

    await page.goto(`/t/demo/deleted-boards?q=${id}`);
    const old = row(page, `Old ${id}`);
    await expect(old).toContainText('Link is taken');
    await old.getByRole('button', { name: 'Bring back' }).click();
    await expect(old).toContainText('New link');
    const href = await old.getByRole('link').getAttribute('href');
    const uid = /\/board\/([^/?]+)/.exec(href ?? '')?.[1] ?? '';
    boards.push(uid);
    expect(uid).not.toBe(link);
    const there = (await (await request.get(`${BOARDS_API}/${uid}`)).json()) as { title: string };
    expect(there.title).toBe(`Old ${id}`);

    const campaigns = row(page, `Campaigns ${id}`);
    await expect(campaigns).toContainText('Folder is gone');
    await campaigns.getByRole('button', { name: 'Bring back…' }).click();
    const dialog = page.getByRole('dialog', { name: `Bring back “Campaigns ${id}”` });
    await dialog.getByText(`Make the folder “Ads” again in Shop ${id}`).click();
    await dialog.getByRole('button', { name: 'Bring back' }).click();
    await expect(campaigns).toContainText('Back in');
    await expect(campaigns).toContainText(`Shared / Shop ${id} / Ads`);
    const tree = (await (await request.get('/api/dash/v1/board-tree')).json()) as {
      folders: { uid: string; title: string; parent: string }[];
    };
    const made = tree.folders.filter((f) => f.parent === shop);
    expect(made.map((f) => f.title)).toEqual(['Ads']);
    folders.push(...made.map((f) => f.uid));
  });
});

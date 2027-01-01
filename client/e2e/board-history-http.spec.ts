/**
 * `e2e:board-history-http` (SRF-023): the history of a board through the BFF and PostgreSQL: what the server says of each save, a move
 * and a note, in the page's words; and older versions, a page at a time.
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard, panelSpec } from './boardApi.ts';

const list = (page: Page) =>
  page.getByRole('region', { name: 'Versions of the board, newest first' });
const row = (page: Page, n: number) => list(page).locator(`[data-version="${String(n)}"]`);
const cpu = panelSpec({
  id: 'cpu',
  title: 'CPU usage',
  text: 'avg(up)',
  grid: [0, 0, 6, 8],
  vis: { kind: 'line' },
});

async function save(
  request: APIRequestContext,
  uid: string,
  etag: number,
  spec: object,
  message?: string,
): Promise<void> {
  const r = await request.put(`${BOARDS_API}/${uid}`, {
    headers: { 'If-Match': `"${String(etag)}"` },
    data: { spec: { sections: [], ...spec }, ...(message === undefined ? {} : { message }) },
  });
  expect(r.status()).toBe(200);
}

test.describe('e2e:board-history-http', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });
  let uid: string | null = null;
  let folder: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    if (folder !== null) await request.delete(`/api/dash/v1/folders/${folder}`);
    uid = folder = null;
  });

  test('saves, a note and a move', async ({ page, request }) => {
    const id = crypto.randomUUID().slice(0, 8);
    const made = await request.post('/api/dash/v1/folders', {
      data: { title: `Ops ${id}`, parent: 'root' },
    });
    folder = ((await made.json()) as { uid: string }).uid;
    uid = await createBoard(request, `Hosts ${id}`, []);
    await save(request, uid, 1, { title: `Hosts ${id}`, panels: [cpu] });
    await save(
      request,
      uid,
      2,
      { title: `Hosts ${id}`, panels: [{ ...cpu, vis: { kind: 'table' } }] },
      'easier to read',
    );
    expect((await request.put(`${BOARDS_API}/${uid}/folder`, { data: { folder } })).status()).toBe(
      204,
    );
    await save(request, uid, 3, { title: `Machines ${id}`, panels: [] });
    await page.goto(`/t/default/board/${uid}/history`);
    await expect(row(page, 4)).toContainText('Renamed from');
    await expect(row(page, 4)).toContainText('Live');
    await row(page, 4).getByRole('button', { name: 'and 1 more' }).click();
    await expect(row(page, 4)).toContainText('Removed CPU usage');
    await expect(row(page, 3)).toContainText('Made CPU usage a table (was a line chart)');
    await expect(row(page, 3)).toContainText('easier to read');
    await expect(row(page, 2)).toContainText('Added CPU usage');
    await expect(row(page, 1)).toContainText('Made the board');
    await expect(list(page).locator('[data-event]')).toContainText(
      `Moved from Shared to Ops ${id}`,
    );
  });

  test('older versions come a page at a time', async ({ page, request }) => {
    uid = await createBoard(request, 'Long story', []);
    for (let n = 1; n < 60; n++)
      await save(request, uid, n, { title: `Story ${String(n)}`, panels: [] }, `step ${String(n)}`);
    await page.goto(`/t/default/board/${uid}/history`);
    await expect(row(page, 60)).toContainText('step 59');
    await expect(row(page, 11)).toBeVisible();
    await expect(row(page, 10)).toHaveCount(0);
    await list(page).getByRole('button', { name: 'Show older' }).click();
    await expect(row(page, 1)).toContainText('Made the board');
    await expect(list(page).getByRole('button', { name: 'Show older' })).toHaveCount(0);
  });
});

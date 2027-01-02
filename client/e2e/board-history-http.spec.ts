/**
 * `e2e:board-history-http` (SRF-023): the history of a board through the BFF and PostgreSQL: what the server says of each save, a move
 * and a note, in the page's words; and older versions, a page at a time.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { deleteRules, RULES_API } from './alertAuthoring.ts';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { animationsDone } from './helpers.ts';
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
    await page.goto(`/t/demo/board/${uid}/history`);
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

  test('several saves, with an id that is used again, and a list that can’t be read again', async ({
    page,
    request,
  }) => {
    const title = 'Used again';
    uid = await createBoard(request, title, []);
    const other = { ...cpu, title: 'Queue', query: { lang: 'promql', text: 'sum(up)' } };
    await save(request, uid, 1, { title, panels: [cpu] });
    await save(request, uid, 2, { title, panels: [] }, 'start');
    await save(request, uid, 3, { title, panels: [cpu] }, 'here');
    await save(request, uid, 4, { title, panels: [] });
    await save(request, uid, 5, { title, panels: [other] });
    await save(request, uid, 6, { title, panels: [other], tags: ['x'] }, 'end');
    await page.goto(`/t/demo/board/${uid}/history`);
    const run = list(page).locator('[data-saves="2"]');
    await expect(run).toContainText('Removed CPU usage');
    await expect(run).toContainText('and 1 more, in 2 saves');

    const versions = `**/api/dash/v1/boards/${uid}/versions*`;
    await page.route(versions, (r) => r.fulfill({ status: 503, json: {} }));
    await page
      .getByRole('button', { name: /^Refresh/ })
      .first()
      .click();
    const old = page.getByRole('alert').filter({ hasText: 'What you see may be old' });
    await expect(old).toBeVisible();
    await expect(row(page, 7)).toBeVisible();
    const r = await new AxeBuilder({ page }).include('main').analyze();
    expect(r.violations.map((v) => v.id)).toEqual([]);
    await page.screenshot({ path: test.info().outputPath('old.png') });
    await page.unroute(versions);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(old).toHaveCount(0);
    await expect(list(page)).toBeFocused();

    await deleteBoard(request, uid);
    await page.route(versions, (r404) =>
      r404.fulfill({
        status: 404,
        json: { error: { code: 'not_found', message: 'board not found' } },
      }),
    );
    await page
      .getByRole('button', { name: /^Refresh/ })
      .first()
      .click();
    await expect(page.getByText('This board isn’t there, or you can’t see it.')).toBeVisible();
    await expect(list(page)).toHaveCount(0);
    uid = null;
  });

  test('a restore: the rules that lose their panel, a save meanwhile, and Undo', async ({
    page,
    request,
  }) => {
    const id = crypto.randomUUID().slice(0, 8);
    const [first, second] = [`Shop ${id}`, `Checkout ${id}`];
    const errors = panelSpec({
      id: 'p1',
      title: 'Errors',
      text: 'histogram_quantile(0.99, x)',
      grid: [0, 8, 6, 8],
      vis: { kind: 'line' },
    });
    uid = await createBoard(request, first, []);
    await save(request, uid, 1, { title: second, panels: [cpu, errors] });
    const made = await request.post(RULES_API, {
      data: {
        spec: {
          title: `Errors are high ${id}`,
          ownerTeam: 'payments',
          kind: 'threshold',
          queries: [{ ref: 'A', lang: 'promql', text: 'histogram_quantile(0.99, x)' }],
          condition: { type: 'threshold', ref: 'A', op: 'above', value: 1.5 },
          interval: '1m',
          for: '5m',
          severity: 'SEV2',
          links: [
            {
              board: uid,
              panel: 'p1',
              refs: ['A'],
              origin: true,
              source: {
                boardVersion: 2,
                queryHash:
                  'sha256:daea66874651991c3fd869ce3536ff3d16d4e9629f9620c4bc077783e8f8b1a1',
              },
            },
          ],
        },
      },
    });
    expect(made.status()).toBe(201);
    const rule = ((await made.json()) as { uid: string }).uid;
    const link = async (): Promise<string | undefined> => {
      const r = await request.get(`${RULES_API}/${rule}`);
      return ((await r.json()) as { linkStatus: { state: string }[] }).linkStatus[0]?.state;
    };
    try {
      expect(await link()).toBe('inSync');
      await page.goto(`/t/demo/board/${uid}/history`);
      await row(page, 1).getByRole('button', { name: 'Restore version 1…' }).click();
      const dialog = page.getByRole('dialog', { name: 'Restore version 1?' });
      await expect(dialog).toContainText(`The board is called ${first} again`);
      await expect(dialog).toContainText('CPU usage and Errors go away');
      await expect(dialog).toContainText('1 alert rule loses its panel.');
      await expect(dialog).toContainText(`Errors are high ${id}: Errors goes away`);

      await save(request, uid, 2, { title: second, panels: [cpu, errors], tags: ['new'] });
      const go = dialog.getByRole('button', { name: 'Restore' });
      await expect(go).toBeEnabled();
      await animationsDone(page);
      const at = await go.boundingBox();
      if (at === null) throw new Error('the button has no place');
      const click = () => page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
      // What changes now takes a while to come.
      let release = (): void => undefined;
      const held = new Promise<void>((done) => {
        release = done;
      });
      await page.route('**/versions/1/restore', async (r) => {
        if (r.request().method() === 'GET') await held;
        await r.continue();
      });
      await click();
      const over = dialog.getByRole('button', { name: 'Restore over version 3' });
      await expect(over).toBeVisible();
      await expect(dialog).toContainText(/saved version 3 meanwhile/);
      await expect(dialog).toContainText('Looking at what changes');
      // The second click of a double click, and a key that is held, aren't for what came since, nor for what lies around the dialog.
      const low = await over.boundingBox();
      expect(Math.abs((low?.y ?? 0) - at.y)).toBeLessThan(40);
      await click();
      release();
      await page.keyboard.down('Enter');
      await expect(over).toBeEnabled();
      for (let i = 0; i < 5; i++) await page.keyboard.down('Enter');
      await dialog.getByLabel('Why? (optional)').focus();
      for (let i = 0; i < 5; i++) await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      await expect(dialog).toContainText('The board gets its earlier tags back');
      expect((await request.get(`${BOARDS_API}/${uid}`)).headers()['etag']).toBe('"3"');
      await over.click();
      await expect(row(page, 4)).toContainText('Restored version 1');
      expect(await link()).toBe('unlinked');
      await page.getByRole('button', { name: 'Undo' }).click();
      await expect(row(page, 5)).toContainText('Restored version 3');
      expect(await link()).toBe('inSync');
    } finally {
      await deleteRules(request, [rule]);
    }
  });

  test('the buttons of a restore stay in sight, however much it changes', async ({
    page,
    request,
  }) => {
    uid = await createBoard(request, 'Much', []);
    await save(request, uid, 1, { title: 'More', panels: [cpu] });
    const items = Array.from({ length: 50 }, (_, i) => ({
      what: 'variable',
      did: 'removed',
      name: `v${String(i)}`,
    }));
    await page.route(`**/versions/1/restore`, (r) =>
      r.fulfill({
        json: {
          version: 1,
          same: false,
          private: false,
          changes: { items, more: 3 },
          rules: { items: [], hidden: false },
        },
      }),
    );
    for (const size of [
      { width: 1440, height: 900 },
      { width: 390, height: 600 },
    ]) {
      await page.setViewportSize(size);
      await page.goto(`/t/demo/board/${uid}/history`);
      await row(page, 1).getByRole('button', { name: 'Restore version 1…' }).click();
      const dialog = page.getByRole('dialog', { name: 'Restore version 1?' });
      await expect(dialog.getByRole('button', { name: 'Restore' })).toBeInViewport({ ratio: 1 });
      const body = dialog.getByRole('group', { name: 'What the restore does' });
      await body.focus();
      await page.keyboard.press('End');
      await expect(body.getByText('and 3 more')).toBeInViewport();
      const r = await new AxeBuilder({ page }).include('[role=dialog]').analyze();
      expect(r.violations.map((v) => v.id)).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`long-${String(size.width)}.png`) });
    }
  });

  test('older versions come a page at a time', async ({ page, request }) => {
    uid = await createBoard(request, 'Long story', []);
    for (let n = 1; n < 60; n++)
      await save(request, uid, n, { title: `Story ${String(n)}`, panels: [] }, `step ${String(n)}`);
    await page.goto(`/t/demo/board/${uid}/history`);
    await expect(row(page, 60)).toContainText('step 59');
    await expect(row(page, 11)).toBeVisible();
    await expect(row(page, 10)).toHaveCount(0);
    await list(page).getByRole('button', { name: 'Show older' }).click();
    await expect(row(page, 1)).toContainText('Made the board');
    await expect(list(page).getByRole('button', { name: 'Show older' })).toHaveCount(0);
  });
});

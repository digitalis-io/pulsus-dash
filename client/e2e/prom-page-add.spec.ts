/**
 * `e2e:prom-page-add` (SRF-082): what the PromQL page shows becomes a panel of a board that draws the same. By keys on the stub
 * build; through the server and PostgreSQL with the filters of the address, a top that is chosen at each moment, and somebody
 * else who saves the board at the same time.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { BOARDS_API, createBoard, deleteBoard } from './boardApi.ts';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { open, searchOf } from './helpers.ts';

/** The three numbers of each series, whatever the order of the columns and rows. */
async function numbers(table: Locator): Promise<string[]> {
  const rows = await table.locator('tbody tr').evaluateAll((all) =>
    all.map((r) =>
      [...r.querySelectorAll('td')]
        .slice(-3)
        .map((c) => c.textContent.trim())
        .sort()
        .join(' '),
    ),
  );
  return rows.sort();
}
const result = (page: Page) => page.locator('[data-prom-result]').getByRole('table');
const drawn = (page: Page) => page.locator('[data-chart-frame][data-frame-ready="true"]');
const panel = (page: Page, title: string) =>
  page.locator('[data-panel-id]').filter({ has: page.getByRole('heading', { name: title }) });

async function openDialog(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Add to a board' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add to a board' });
  await expect(dialog.getByRole('searchbox', { name: 'Find a board' })).toBeFocused();
  return dialog;
}

test.describe('e2e:prom-page-add', () => {
  test('by keys alone: the board is found by name, and draws what the page drew', async ({
    page,
  }) => {
    const q = 'sum by (service) (http_requests_in_flight)';
    await open(
      page,
      `/t/demo/query/promql?from=now-1h&to=now&refresh=off&q=${encodeURIComponent(q)}`,
    );
    await expect(drawn(page)).toBeVisible();
    const before = await numbers(result(page));
    expect(before.length).toBeGreaterThan(0);

    await page.getByRole('button', { name: 'Save', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu')).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('menuitem', { name: 'Add to a board' })).toBeFocused();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Add to a board' });
    await expect(dialog.getByRole('searchbox', { name: 'Find a board' })).toBeFocused();
    const boards = dialog.getByRole('treeitem').filter({ hasNot: page.locator('[data-personal]') });
    const name = (await boards.last().textContent())?.trim() ?? '';
    await page.keyboard.type(name.slice(0, 12).toLowerCase());
    await page.keyboard.press('Enter');
    const chosen = dialog.getByRole('treeitem', { selected: true });
    await expect(chosen).toBeFocused();
    const title = (await chosen.textContent())?.trim() ?? '';
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);
    const link = page.getByRole('link', { name: `Open ${title}` });
    await expect(link).toBeFocused();
    await page.keyboard.press('Enter');

    await expect(page).toHaveURL(/\/t\/demo\/board\//);
    expect(searchOf(page)['from']).toBe('now-1h');
    const added = panel(page, 'http_requests_in_flight by service');
    await added.scrollIntoViewIfNeeded();
    await expect(drawn(page).and(added.locator('[data-chart-frame]'))).toBeVisible();
    await expect(added).toHaveAttribute('data-panel-vis', 'line');
    expect(await numbers(added.getByRole('table'))).toEqual(before);
  });

  test('Escape leaves everything as it was, with the focus on Save', async ({ page }) => {
    await open(page, '/t/demo/query/promql?from=now-1h&to=now&refresh=off&q=up');
    await expect(drawn(page)).toBeVisible();
    await openDialog(page);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeFocused();
  });
});

const WINDOW = 'from=2026-01-01T00:00:00.000Z&to=2026-01-01T01:00:00.000Z&refresh=off';
const NOVEMBER = 'from=2026-11-19T12:00:00.000Z&to=2026-11-19T13:00:00.000Z&refresh=off';
interface Saved {
  etag: string;
  spec: {
    title: string;
    panels: { id: string; title: string; query: { text: string; rankBy?: string } }[];
  };
}

test.describe('e2e:prom-page-add (server)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });
  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });
  const OURS = { id: 'p1', title: 'Before', text: 'up', grid: [0, 0, 12, 8] } as const;

  for (const [name, win, q, extra, text, rankBy] of [
    [
      'the filters of the address',
      NOVEMBER,
      'histogram_quantile(0.99, x)',
      '&f=env%3Dprod',
      'histogram_quantile(0.99, x{env="prod"})',
      undefined,
    ],
    [
      'a top at each moment',
      WINDOW,
      'topk(10, pods_cpu)',
      '&rank=step',
      'topk(10, pods_cpu)',
      'step',
    ],
  ] as const)
    test(`draws the same: ${name}`, async ({ page, request }) => {
      const title = `Add ${crypto.randomUUID().slice(0, 8)}`;
      uid = await createBoard(request, title, [{ ...OURS, grid: [...OURS.grid] }]);
      await page.goto(`/t/demo/query/promql?${win}&q=${encodeURIComponent(q)}${extra}`);
      await expect(drawn(page)).toBeVisible();
      const before = await numbers(result(page));
      expect(before.length).toBeGreaterThan(0);

      const dialog = await openDialog(page);
      await page.keyboard.type(title);
      await dialog.getByRole('treeitem', { name: title }).click();
      const field = dialog.getByRole('textbox', { name: 'Panel title' });
      await field.fill('Mine');
      await dialog.getByRole('button', { name: 'Add', exact: true }).click();
      await page.getByRole('link', { name: `Open ${title}` }).click();
      const added = panel(page, 'Mine');
      await added.scrollIntoViewIfNeeded();
      await expect(added.getByRole('table')).toBeVisible();
      expect(await numbers(added.getByRole('table'))).toEqual(before);

      const { spec } = (await (await request.get(`${BOARDS_API}/${uid}`)).json()) as Saved;
      expect(spec.panels.map((p) => p.title)).toEqual(['Before', 'Mine']);
      expect(spec.panels[1]?.query).toEqual({
        lang: 'promql',
        text,
        ...(rankBy === undefined ? {} : { rankBy }),
      });
    });

  test('somebody else saves the board in between: both changes are there', async ({
    page,
    request,
  }) => {
    const title = `Race ${crypto.randomUUID().slice(0, 8)}`;
    const at = await createBoard(request, title, [{ ...OURS, grid: [...OURS.grid] }]);
    uid = at;
    await page.goto(`/t/demo/query/promql?${WINDOW}&q=pods_cpu`);
    await expect(drawn(page)).toBeVisible();
    let saves = 0;
    await page.route(`**${BOARDS_API}/${at}`, async (route) => {
      if (route.request().method() === 'PUT' && saves++ === 0) {
        const head = (await (await request.get(`${BOARDS_API}/${at}`)).json()) as Saved;
        const theirs = {
          ...head.spec,
          panels: head.spec.panels.map((p) => ({ ...p, title: 'Theirs' })),
        };
        const put = await request.put(`${BOARDS_API}/${at}`, {
          headers: { 'If-Match': `"${head.etag}"` },
          data: { spec: theirs },
        });
        expect(put.ok()).toBe(true);
      }
      await route.continue();
    });
    const dialog = await openDialog(page);
    await page.keyboard.type(title);
    await page.keyboard.press('Enter');
    await expect(dialog.getByRole('treeitem', { selected: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('link', { name: `Open ${title}` })).toBeFocused();
    expect(saves).toBe(2);
    const { spec } = (await (await request.get(`${BOARDS_API}/${at}`)).json()) as Saved;
    expect(spec.panels.map((p) => p.title)).toEqual(['Theirs', 'pods_cpu']);
  });
});

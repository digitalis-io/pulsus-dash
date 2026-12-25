/**
 * `e2e:failed-stylesheets` (#769): a stylesheet whose request failed is requested again by the next
 * view that needs it, on the production build through the http-mode BFF. It neither leaves another
 * page or dialog unstyled nor blocks one that does not need it. Each test stays in one page load
 * (`STAYED`): a reload would request everything anew. Chromium only (`chromiumOnly`), as
 * `e2e:lazy-load retry`: Firefox and WebKit follow in #462.
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { expectStyled } from './sheets.ts';

const FROM = '2026-01-01T12:00:00.000Z';
const TO = '2026-01-01T13:00:00.000Z';
const WINDOW = `from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;
/** The stylesheets that the alert dialogs of a board share with the rule editor. */
const ALERT_SHEETS = ['SeriesMatcher', 'condition'];
const ALERT_CSS = /\/assets\/(?:SeriesMatcher|condition)-[^/]+\.css$/;
const STREAM_CSS = /\/assets\/LogStream-[^/]+\.css$/;

/** Aborts the requests of `url` until the returned function is called; `count` says how many. */
async function abort(
  page: Page,
  url: RegExp,
): Promise<{ count: () => number; end: () => Promise<void> }> {
  let n = 0;
  await page.route(url, async (r) => {
    n += 1;
    await r.abort('failed');
  });
  return { count: () => n, end: () => page.unroute(url) };
}

/** Marks the page, so the end of the test can tell that it was never reloaded. */
const mark = (page: Page): Promise<void> =>
  page.evaluate(() => {
    document.documentElement.dataset['stayed'] = '';
  });
const expectStayed = (page: Page): Promise<void> =>
  expect(page.locator('html')).toHaveAttribute('data-stayed', '');

const nav = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name, exact: true });

async function openPanelItem(page: Page, item: string | RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Panel menu: Rate' }).click();
  await page.getByRole('menuitem', { name: item }).click();
}

test.describe('e2e:failed-stylesheets', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  let title = '';
  test.beforeEach(async ({ request }) => {
    title = `FS ${crypto.randomUUID()}`;
    uid = await createBoard(request, title, [
      { id: 'p-1', title: 'Rate', text: 'up', grid: [0, 0, 6, 8], vis: { kind: 'line' } },
      { id: 'p-2', title: 'Lines', text: '{app="checkout"}', grid: [6, 0, 6, 8], lang: 'logql' },
    ]);
  });
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  const openBoard = async (page: Page): Promise<void> => {
    await page.goto(`/t/demo/board/${uid ?? ''}?${WINDOW}`);
    await expect(page.getByRole('heading', { level: 3, name: 'Rate' })).toBeVisible();
    await mark(page);
  };
  /** From the boards page, without a reload. */
  const followBoard = async (page: Page): Promise<void> => {
    await nav(page, 'Boards').click();
    await page.getByRole('main').getByRole('link', { name: title }).click();
    await expect(page.getByRole('heading', { level: 3, name: 'Rate' })).toBeVisible();
  };
  const newRule = (page: Page) => page.getByRole('link', { name: 'New rule' });

  test('a dialog opened offline on a board leaves the rule editor and its preview styled', async ({
    page,
    context,
  }) => {
    await openBoard(page);
    await expect(page.locator('[data-panel="p-2"] [data-log-stream]')).toBeVisible();
    await context.setOffline(true);
    await openPanelItem(page, /^Add alert…/);
    const shell = page.getByRole('dialog', { name: 'Alert editing' });
    await expect(shell.getByRole('alert')).toContainText("Alert editing couldn't be loaded");
    await context.setOffline(false);
    await shell.getByRole('button', { name: 'Close', exact: true }).last().click();
    await expect(shell).toBeHidden();

    await nav(page, 'Rules').click();
    await newRule(page).click();
    await expect(page.getByRole('textbox', { name: 'Threshold value' })).toBeVisible();
    await expectStyled(page.locator('main'), ALERT_SHEETS, ALERT_SHEETS);
    await page.getByRole('button', { name: 'Preview notification' }).click();
    const drawer = page.getByRole('dialog', { name: 'Notification preview' });
    await expect(drawer).toBeVisible();
    await expectStyled(
      drawer,
      ['NotificationPreviewDrawer', ...ALERT_SHEETS],
      ['NotificationPreviewDrawer'],
    );
    await expectStayed(page);
  });

  test("the log stream's, failed on a board, is requested again by Explore › Logs", async ({
    page,
  }) => {
    const css = await abort(page, STREAM_CSS);
    await openBoard(page);
    await expect(page.locator('[data-panel="p-2"]').getByRole('alert')).toBeVisible();
    expect(css.count()).toBeGreaterThan(0);
    await css.end();
    await nav(page, 'Logs').click();
    await expect(page.getByRole('textbox', { name: /query/i }).first()).toBeVisible();
    await expectStyled(page.locator('main'), ['LogStream']);
    await expectStayed(page);
  });

  test("the log stream's, failed before any board was opened, is requested again by a board", async ({
    page,
  }) => {
    await page.goto(`/t/demo/boards?${WINDOW}`);
    await mark(page);
    const css = await abort(page, STREAM_CSS);
    await nav(page, 'Logs').hover();
    await expect.poll(css.count).toBeGreaterThan(0);
    await page.waitForLoadState('networkidle');
    await css.end();
    await followBoard(page);
    const stream = page.locator('[data-panel="p-2"] [data-log-stream]');
    await expect(stream).toBeVisible();
    await expectStyled(stream, ['LogStream'], ['LogStream']);
    await expectStayed(page);
  });

  test("the rule editor's, failed before any board was opened, are requested again by the alert dialogs", async ({
    page,
  }) => {
    await page.goto(`/t/demo/alerts/rules?${WINDOW}`);
    await mark(page);
    const css = await abort(page, ALERT_CSS);
    await newRule(page).hover();
    // The rules page has loaded `condition` itself, so at least the other.
    await expect.poll(css.count).toBeGreaterThan(0);
    await page.waitForLoadState('networkidle');
    await css.end();
    await followBoard(page);
    await openPanelItem(page, /^Add alert…/);
    const dialog = page.getByRole('dialog', { name: 'New alert · Rate' });
    await expect(dialog).toBeVisible();
    await expectStyled(dialog, ALERT_SHEETS, ALERT_SHEETS);
    await expectStayed(page);
  });

  test('a route whose stylesheet failed opens styled with Retry', async ({ page }) => {
    await page.goto(`/t/demo/alerts/rules?${WINDOW}`);
    await mark(page);
    const css = await abort(page, ALERT_CSS);
    await newRule(page).click();
    const retry = page.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible();
    await css.end();
    await retry.click();
    await expect(page.getByRole('textbox', { name: 'Threshold value' })).toBeVisible();
    await expectStyled(page.locator('main'), ALERT_SHEETS, ALERT_SHEETS);
    await expectStayed(page);
  });

  test('one that stays broken does not block the Retry of an editor that does not need it', async ({
    page,
  }) => {
    const dialogs = await abort(page, /\/assets\/PanelAlertDialogs-[^/]+\.css$/);
    const editor = await abort(page, /\/assets\/PanelEditor-[^/]+\.js$/);
    await openBoard(page);
    await openPanelItem(page, 'Edit panel');
    const dialog = page.getByRole('dialog', { name: 'Edit panel' });
    await expect(dialog.getByRole('alert')).toContainText("The editor couldn't be loaded");
    expect(dialogs.count(), 'the menu started the alert dialogs').toBeGreaterThan(0);
    await editor.end();
    await dialog.getByRole('button', { name: 'Retry' }).click();
    await expect(dialog.getByRole('textbox', { name: 'Title' })).toBeVisible();
    await expectStyled(dialog, ['PanelEditor'], ['PanelEditor']);
    await expectStayed(page);
  });
});

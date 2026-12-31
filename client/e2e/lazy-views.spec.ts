/**
 * `e2e:lazy-views` (#769): a view that loads on demand inside a page shows its own notice with Retry
 * when its stylesheet or script fails, on the production build through the http-mode BFF. The page
 * around it stays, with its unsaved draft; Retry, by keyboard, opens the view styled, and the focus
 * is never lost. The 3D workspace needs the GPU engine, which this suite pins off: its case is
 * `ChartFrame.workspace3d.test.tsx`'s. Chromium only (`chromiumOnly`).
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard, type PanelInput } from './boardApi.ts';
import { createTextBoard, timeTrigger } from './helpers.ts';
import { boardUrl, K_FROM, K_TO, P99, panel } from './inspectorBoards.ts';
import { abort, expectStayed, expectStyled, mark } from './sheets.ts';

const FAILED = /couldn't be loaded/;
const LINE: PanelInput = {
  id: 'p1',
  title: 'p99 latency',
  text: P99,
  grid: [0, 0, 12, 8],
  vis: { kind: 'line' },
};
const LOGS: PanelInput = {
  id: 'p2',
  title: 'Lines',
  text: '{app="checkout"}',
  grid: [0, 8, 12, 10],
  lang: 'logql',
  vis: { kind: 'logs' },
};

/** 2026-11-19 12:00 UTC: the hour of the fake's patterns answer (`log-patterns.spec.ts`). */
const LOGS_FROM = 1795089600000;

const css = (chunk: string): RegExp => new RegExp(`/assets/${chunk}-[^/]+\\.css$`);
const js = (chunk: string): RegExp => new RegExp(`/assets/${chunk}-[^/]+\\.js$`);

/** The focus is on an element inside `root`, or on it. */
const expectFocusIn = (root: Locator): Promise<void> =>
  expect
    .poll(() => root.evaluate((el) => el.contains(document.activeElement)), {
      message: 'the focus is in the view',
    })
    .toBe(true);

/**
 * The notice of a failed view in `root`; its Retry, pressed by keyboard once `end` lets it load. After a
 * second failure it says that a reload may help and, with `unsaved` changes, that they would be lost.
 */
async function retry(
  page: Page,
  root: Locator,
  end: () => Promise<void>,
  unsaved = false,
): Promise<void> {
  const again = root.getByText('A new version may have been released');
  await expect(root.getByRole('alert').filter({ hasText: FAILED })).toBeVisible();
  const button = root.getByRole('button', { name: 'Retry' });
  // Still failing: the notice stays, and so does the focus.
  await button.focus();
  await page.keyboard.press('Enter');
  await expect(again).toBeVisible();
  await expect(root.getByText('loses your unsaved changes')).toHaveCount(unsaved ? 1 : 0);
  await expect(root.getByRole('button', { name: 'Reload the page' })).toBeVisible();
  await expect(button).toBeFocused();
  await end();
  await page.keyboard.press('Enter');
  await expect(root.getByText(FAILED)).toHaveCount(0);
}

/** Edit mode with an unsaved section. */
async function draftBoard(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Edit board' }).click();
  await page.getByRole('button', { name: 'Add section' }).click();
  const title = page.getByRole('textbox', { name: 'Section 1 title' });
  await title.fill('Unsaved');
  return title;
}

test.describe('e2e:lazy-views', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });
  const open = async (page: Page, title: string, from = K_FROM, to = K_TO): Promise<void> => {
    await page.goto(boardUrl(uid ?? '', from, to));
    await expect(page.getByRole('heading', { level: 3, name: title })).toBeVisible();
    await mark(page);
  };

  for (const [what, file] of [
    ['stylesheet', css('NotificationPreviewDrawer')],
    ['script', js('NotificationPreviewDrawer')],
  ] as const) {
    test(`the notification preview's ${what} fails: the rule's draft stays`, async ({ page }) => {
      await page.goto('/t/demo/alerts/rules/new');
      await mark(page);
      const title = page.getByRole('textbox', { name: 'Title' });
      await title.fill('Unsaved rule');
      const failing = await abort(page, file);
      const opener = page.getByRole('button', { name: 'Preview notification' });
      await opener.click();
      const main = page.locator('main');
      await expect(main.getByRole('alert').filter({ hasText: FAILED })).toBeVisible();
      await expect(title).toHaveValue('Unsaved rule');
      // Close puts the notice away; the button asks anew.
      await main.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(main.getByRole('alert').filter({ hasText: FAILED })).toHaveCount(0);
      await expect(opener).toBeFocused();
      await page.keyboard.press('Enter');
      await retry(page, main, failing.end, true);
      const drawer = page.getByRole('dialog', { name: 'Notification preview' });
      await expect(drawer).toBeVisible();
      await expectStyled(
        drawer,
        ['NotificationPreviewDrawer', 'SeriesMatcher', 'condition'],
        ['NotificationPreviewDrawer'],
      );
      await expectFocusIn(drawer);
      await expect(title).toHaveValue('Unsaved rule');
      await page.keyboard.press('Escape');
      await expect(opener).toBeFocused();
      await expectStayed(page);
    });
  }

  test("the time range dialog's stylesheet fails on a board: the board and its draft stay", async ({
    page,
    request,
  }) => {
    uid = await createBoard(request, `LV ${crypto.randomUUID()}`, [LINE]);
    const failing = await abort(page, css('TimeRangeDialog'));
    await open(page, LINE.title);
    const draft = await draftBoard(page);
    const trigger = timeTrigger(page);
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Time range' });
    await expect(dialog.getByRole('alert')).toContainText(FAILED);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(draft).toHaveValue('Unsaved');
    await page.keyboard.press('Enter');
    await retry(page, dialog, failing.end, true);
    await expect(dialog.getByRole('listbox', { name: 'Quick ranges' })).toBeVisible();
    await expectStyled(dialog, ['TimeRangeDialog'], ['TimeRangeDialog']);
    await expectFocusIn(dialog.getByRole('listbox', { name: 'Quick ranges' }));
    await page.keyboard.press('Escape');
    await expect(draft).toHaveValue('Unsaved');
    await expectStayed(page);
  });

  test("the log patterns' stylesheet fails: the panel and its board stay", async ({
    page,
    request,
  }) => {
    uid = await createBoard(request, `LV ${crypto.randomUUID()}`, [
      LINE,
      { ...LOGS, grid: [0, 8, 12, 10] },
    ]);
    const failing = await abort(page, css('PatternList'));
    await open(page, LOGS.title, LOGS_FROM, LOGS_FROM + 3_600_000);
    const p = panel(page, 'p2');
    await p.scrollIntoViewIfNeeded();
    const show = p.getByRole('radiogroup', { name: 'Show' });
    await show.getByRole('radio', { name: 'Patterns' }).click();
    await expect(p.getByRole('alert').filter({ hasText: FAILED })).toBeVisible();
    await expect(panel(page, 'p1')).toBeAttached();
    await retry(page, p, failing.end);
    await expect(p.locator('[data-pattern-row]')).toHaveCount(3);
    await expectStyled(p, ['PatternList'], ['PatternList']);
    await expectFocusIn(p);
    await expect(show.getByRole('radio', { name: 'Patterns' })).toBeChecked();
    await expectStayed(page);
  });

  test("the board grid's stylesheet fails: the board's page stays, and Retry shows its panels", async ({
    page,
    request,
  }) => {
    uid = await createBoard(request, `LV ${crypto.randomUUID()}`, [LINE]);
    const failing = await abort(page, css('BoardGrid'));
    await page.goto(boardUrl(uid, K_FROM, K_TO));
    const main = page.locator('main');
    await expect(main.getByRole('alert').filter({ hasText: FAILED })).toBeVisible();
    await mark(page);
    await expect(page.getByRole('button', { name: 'Edit board' })).toBeVisible();
    await retry(page, main, failing.end);
    await expect(page.getByRole('heading', { level: 3, name: LINE.title })).toBeVisible();
    await expectStyled(main, ['BoardGrid']);
    await expectFocusIn(main);
    await expectStayed(page);
  });

  test("a Text widget's stylesheet fails: the board stays, and Retry shows the text", async ({
    page,
    request,
  }) => {
    uid = await createTextBoard(request, `LV ${crypto.randomUUID()}`, [
      { id: 'p-1', title: 'Text', content: '# Notes', grid: [0, 0, 12, 8] },
    ]);
    const failing = await abort(page, css('TextMarkdown'));
    await open(page, 'Text');
    const p = panel(page, 'p-1');
    await retry(page, p, failing.end);
    await expect(p.getByRole('heading', { name: 'Notes' })).toBeVisible();
    await expectStyled(p, ['TextMarkdown']);
    await expectFocusIn(p);
    await expectStayed(page);
  });

  test('the decoder of log answers is gone: the lines and the chart ask for a reload, and a refresh brings them', async ({
    page,
    request,
  }) => {
    const line: PanelInput = {
      ...LOGS,
      id: 'p3',
      title: 'Counted',
      text: 'sum by (level) (count_over_time({app="checkout"}[1m]))',
      grid: [0, 18, 12, 8],
      vis: { kind: 'line' },
    };
    uid = await createBoard(request, `LV ${crypto.randomUUID()}`, [LOGS, line]);
    const failing = await abort(page, js('logs'));
    // The hour of the fake's answers: 2026-01-01 12:00 UTC.
    await open(page, LOGS.title, 1767268800000, 1767272400000);
    const [lines, chart] = [panel(page, 'p2'), panel(page, 'p3')];
    for (const p of [lines, chart]) {
      await p.scrollIntoViewIfNeeded();
      const said = p.getByRole('alert').first();
      await expect(said).toContainText('A new version may have been released');
      await expect(said).toContainText('reload the page');
      await expect(p.getByText('could not be reached')).toHaveCount(0);
    }
    await failing.end();
    await page.getByRole('button', { name: 'Refresh now' }).click();
    for (const p of [lines, chart]) {
      await p.scrollIntoViewIfNeeded();
      await expect(p.getByText('A new version may have been released')).toHaveCount(0);
    }
    await expect(lines.getByRole('list', { name: `Log lines: ${LOGS.title}` })).toBeVisible();
    await expectStayed(page);
  });
});

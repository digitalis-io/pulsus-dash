/**
 * `e2e:quick-edits` (#863): what is typed into a query is there after the next edit, however busy the
 * page is, on the production build through the http-mode BFF with the real editor. An edit of a query
 * writes the panel's whole list of queries as it was last rendered, so each edit must be rendered
 * before the next one: React does that as the next key, press or change of focus arrives. Here its own
 * tasks come late (`holdTasks`), and the name of the query is typed right after its text: by keys, an
 * input method, a paste, a completion, and in the plain field that stands in when the editor cannot
 * load. The same in the rule editor. Chromium only (`chromiumOnly`).
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';

declare global {
  interface Window {
    /** How late the page's posted tasks come, ms. */
    __late?: number;
  }
}

const LATE_MS = 1_500;

/** Must run before the page loads: React's scheduler posts its tasks through a `MessageChannel`. */
async function lateTasks(page: Page): Promise<void> {
  await page.addInitScript(() => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called on the port below
    const post = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (this: MessagePort, ...args: unknown[]): void {
      const send = (): void => {
        Reflect.apply(post, this, args);
      };
      if (window.__late === undefined) send();
      else setTimeout(send, window.__late);
    };
  });
}
const holdTasks = (page: Page): Promise<void> =>
  page.evaluate((ms) => {
    window.__late = ms;
  }, LATE_MS);

/** Commits `text` through an input method, shown as `composed` before. */
async function compose(page: Page, composed: string, text: string): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', {
    text: composed,
    selectionStart: composed.length,
    selectionEnd: composed.length,
  });
  await cdp.send('Input.insertText', { text });
}

test.describe('e2e:quick-edits', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, permissions: ['clipboard-read', 'clipboard-write'] });

  let uid: string | null = null;
  test.beforeEach(async ({ page, request }) => {
    await lateTasks(page);
    uid = await createBoard(request, `QE ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Rate',
        text: '',
        queries: [
          { ref: 'A', lang: 'promql', text: 'up' },
          { ref: 'B', lang: 'promql', text: 'up' },
        ],
        grid: [0, 0, 6, 8],
        vis: { kind: 'line' },
      },
    ]);
  });
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  /** The panel editor with the caret at the end of query B. */
  async function atQueryB(page: Page): Promise<{ query: Locator; name: Locator }> {
    await page.goto(`/t/demo/board/${uid ?? ''}?from=now-1h&to=now&refresh=off`);
    await page.getByRole('button', { name: 'Panel menu: Rate' }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit panel' });
    const query = dialog.getByRole('textbox', { name: 'Query B' });
    await query.click();
    await page.keyboard.press('End');
    return { query, name: dialog.getByRole('textbox', { name: 'Legend name B' }) };
  }
  /** Types into `next` while the tasks are held, and waits until they have run. */
  async function thenType(page: Page, next: Locator, text: string): Promise<void> {
    await next.click();
    await page.keyboard.type(text);
    await page.waitForTimeout(2 * LATE_MS);
    await expect(next).toHaveValue(text);
  }

  for (const [way, enter, text] of [
    ['keys', (page) => page.keyboard.type('_total'), 'up_total'],
    ['an input method', (page) => compose(page, 'にほん', '日本'), 'up日本'],
    [
      'a paste',
      async (page) => {
        await page.evaluate(() => navigator.clipboard.writeText('_pasted'));
        await page.keyboard.press('ControlOrMeta+V');
      },
      'up_pasted',
    ],
  ] as const satisfies readonly [string, (page: Page) => Promise<void>, string][]) {
    test(`${way}, then the name of the query`, async ({ page }) => {
      const { query, name } = await atQueryB(page);
      await holdTasks(page);
      await enter(page);
      await thenType(page, name, 'inserts');
      await expect(query).toHaveText(text);
    });
  }

  test('a completion, then the name of the query', async ({ page }) => {
    const { query, name } = await atQueryB(page);
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type('su');
    const sum = page.locator('.cm-tooltip-autocomplete li').filter({ hasText: /^sum/ }).first();
    await expect(sum).toBeVisible();
    await holdTasks(page);
    await sum.click();
    await expect(query).toHaveText('sum');
    await thenType(page, name, 'inserts');
    await expect(query).toHaveText('sum');
  });

  test('the plain field, then the name of the query', async ({ page }) => {
    await page.route(/\/assets\/editor-ui-[^/]+\.js$/, (r) => r.abort('failed'));
    const { query, name } = await atQueryB(page);
    await holdTasks(page);
    await page.keyboard.type('_total');
    await thenType(page, name, 'inserts');
    await expect(query).toHaveValue('up_total');
  });

  test('a query of the rule editor, then its expression', async ({ page }) => {
    await page.goto('/t/demo/alerts/rules/new');
    const query = page.getByRole('textbox', { name: 'Query A' });
    await query.click();
    await page.keyboard.insertText('up');
    await page.getByRole('button', { name: 'Add expression' }).click();
    const expression = page.getByRole('textbox', { name: 'Expression B' });
    await expect(expression).toBeVisible();
    await query.click();
    await page.keyboard.press('End');
    await holdTasks(page);
    await page.keyboard.type('_total');
    await thenType(page, expression, 'A * 2');
    await expect(query).toHaveText('up_total');
  });
});

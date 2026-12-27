import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { BOARDS_API, createBoard } from './boardApi.ts';
import {
  ADA,
  BEN,
  endSession,
  fillIn,
  NEEDS_SIGN_IN,
  NO_SIGN_IN,
  signIn,
  SIGN_IN_BFF,
  type Person,
} from './signIn.ts';

test.skip(NO_SIGN_IN, NEEDS_SIGN_IN);
test.use({ baseURL: SIGN_IN_BFF });

const VIEW = 'from=2026-01-01T00%3A00%3A00.000Z&to=2026-01-01T01%3A00%3A00.000Z&refresh=off';
const veil = (page: Page) => page.locator('[data-page-cover]');

interface Head {
  readonly version: number;
  readonly title: string;
  readonly updated_by: { readonly name: string };
}
const head = async (request: APIRequestContext, uid: string): Promise<Head> =>
  (await (await request.get(`${BOARDS_API}/${uid}`)).json()) as Head;

/** A board of one panel, open in Edit mode with a changed title of that panel. */
async function editing(page: Page, who: Person): Promise<string> {
  await signIn(page, who, '/t/demo/boards');
  const uid = await createBoard(page.request, `Session ${crypto.randomUUID()}`, [
    { id: 'a', title: 'Memory', text: 'node_memory_free_bytes', grid: [0, 0, 6, 8] },
  ]);
  await page.goto(`/t/demo/board/${uid}?${VIEW}`);
  await page.getByRole('button', { name: 'Edit board' }).click();
  await rename(page, 'Memory', 'Free memory');
  return uid;
}

async function rename(page: Page, from: string, to: string): Promise<void> {
  await page.getByRole('button', { name: `Panel menu: ${from}` }).click();
  await page.getByRole('menuitem', { name: 'Edit panel' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit panel' });
  await editor.getByRole('textbox', { name: 'Title' }).fill(to);
  await editor.getByRole('button', { name: 'Done' }).click();
  await expect(editor).toBeHidden();
}

test.describe('e2e:session-ends-while-editing', () => {
  test('a save in flight and an open dialog: everything is there, one new version', async ({
    page,
    context,
  }) => {
    test.setTimeout(90_000);
    const uid = await editing(page, ADA);
    // A dialog over the board, with a text not yet in the board.
    await page.getByRole('button', { name: 'Panel menu: Free memory' }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit panel' });
    const title = editor.getByRole('textbox', { name: 'Title' });
    await title.fill('Free memory, all hosts');
    await endSession(context);
    await editor.getByRole('textbox', { name: 'Query' }).click();
    await page.keyboard.press('ControlOrMeta+S');

    await expect(veil(page).getByRole('heading', { name: 'Signed out' })).toBeVisible();
    const password = veil(page).getByLabel('Password', { exact: true });
    await expect(password).toBeFocused();
    await expect(veil(page).getByLabel('E-mail')).toHaveValue(ADA.email);
    // Nothing beneath can be reached: Tab stays in the card, and Escape closes nothing.
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press('Tab');
      const outside = await page.evaluate(() => {
        const a = document.activeElement;
        return a !== document.body && a?.closest('[data-page-cover]') === null;
      });
      expect(outside).toBe(false);
    }
    await page.keyboard.press('Escape');

    await fillIn(page, ADA, 'not her password');
    await expect(veil(page).getByText('E-mail or password is wrong.')).toBeVisible();
    await fillIn(page, ADA);
    await expect(veil(page)).toHaveCount(0);
    await expect(title).toHaveValue('Free memory, all hosts');
    await expect
      .poll(async () => (await head(page.request, uid)).version, { timeout: 15_000 })
      .toBe(2);
    await editor.getByRole('button', { name: 'Done' }).click();
    await page.waitForTimeout(1000);
    expect((await head(page.request, uid)).version).toBe(2);
    await expect(page.getByRole('heading', { level: 3 })).toHaveText('Free memory, all hosts');
  });

  test('in the rule editor and the contact point editor the text stays', async ({
    page,
    context,
  }) => {
    test.setTimeout(90_000);
    await signIn(page, ADA, `/t/demo/alerts/rules/new?${VIEW}`);
    const name = `Rule ${crypto.randomUUID()}`;
    const rule = page.getByRole('textbox', { name: 'Title' });
    await rule.fill(name);
    await page.getByRole('textbox', { name: 'Owner team' }).fill('payments');
    await page.getByRole('textbox', { name: 'Query A' }).click();
    await page.keyboard.insertText('queries_select_rate');
    await endSession(context);
    await page.keyboard.press('Shift+Enter');
    await expect(veil(page)).toBeVisible();
    await fillIn(page, ADA);
    await expect(veil(page)).toHaveCount(0);
    await expect(rule).toHaveValue(name);
    await page.getByRole('textbox', { name: 'Threshold value' }).fill('2');
    await page.keyboard.press('ControlOrMeta+S');
    await expect(page).toHaveURL(/\/alerts\/rules\/(?!new\b)[a-z0-9-]+\?/);

    page.on('dialog', (d) => void d.accept());
    await page.goto('/t/demo/alerts/contact-points/new');
    const point = page.getByRole('textbox', { name: 'Name' });
    await point.fill(name);
    await page.getByRole('button', { name: /^Webhook/ }).click();
    await page.getByLabel('URL', { exact: true }).fill('https://hooks.example.test/x');
    await endSession(context);
    await page.keyboard.press('ControlOrMeta+S');
    await expect(veil(page)).toBeVisible();
    await fillIn(page, ADA);
    await expect(veil(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/alerts\/contact-points\/(?!new\b)[a-z0-9-]+/);
    await expect(point).toHaveValue(name);
  });
});

test.describe('e2e:session-other-user', () => {
  test('Ben signs in in another tab: Ada’s page saves nothing as him, and asks before it goes', async ({
    page,
    context,
  }) => {
    test.setTimeout(90_000);
    const uid = await editing(page, ADA);
    const other = await context.newPage();
    await other.goto('/t/demo/boards');
    await other.locator('html[data-shell-ready="true"]').waitFor();
    await other.getByRole('button', { name: /user menu: Ada Okafor$/ }).click();
    await other.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
    // Ada's page is covered at once: she has unsaved changes there.
    await expect(veil(page).getByRole('heading', { name: 'Signed out' })).toBeVisible();
    await fillIn(other, BEN);
    await other.locator('html[data-shell-ready="true"]').waitFor();

    await veil(page).getByRole('button', { name: 'Use another account' }).click();
    await expect(
      veil(page).getByText('Ada Okafor’s unsaved changes on this page will be lost.'),
    ).toBeVisible();
    expect((await head(page.request, uid)).version).toBe(1);
    await veil(page).getByRole('button', { name: 'Discard and go on' }).click();
    await expect(page.getByRole('button', { name: /user menu: Ben Falk$/ })).toBeVisible();
    await expect(page.getByRole('heading', { level: 3 })).toHaveText('Memory');
  });

  test('a cookie of somebody else, which no tab was told of: a save is held, then hers', async ({
    page,
    context,
    browser,
  }) => {
    test.setTimeout(90_000);
    const uid = await editing(page, ADA);
    const bens = await browser.newContext({ baseURL: SIGN_IN_BFF });
    await signIn(await bens.newPage(), BEN, '/t/demo/boards');
    await context.addCookies((await bens.cookies()).filter((c) => c.name.includes('session')));
    await bens.close();

    await page.keyboard.press('ControlOrMeta+S');
    await expect(
      veil(page).getByRole('heading', { name: 'Somebody else signed in' }),
    ).toBeVisible();
    expect((await head(page.request, uid)).version).toBe(1);
    await fillIn(page, ADA);
    await expect(page.getByRole('status', { name: 'Save status' })).toHaveText('Saved');
    const now = await head(page.request, uid);
    expect([now.version, now.updated_by.name]).toEqual([2, ADA.name]);
  });
});

/** `e2e:switch-while-editing` (#60 part E): the commands turn sign-in on and off under a page with a draft. */
import { execFileSync } from 'node:child_process';
import { expect, test, type Page } from '@playwright/test';
import { createBoard } from './boardApi.ts';
import { ADA, BEN, fillIn, head, rename, signIn, veil } from './signIn.ts';

const BFF = 'http://localhost:4179';
const VIEW = 'from=2026-01-01T00%3A00%3A00.000Z&to=2026-01-01T01%3A00%3A00.000Z&refresh=off';
test.skip(
  process.env['E2E_PG_SWITCH_OWNER_URL'] === undefined,
  'needs the third database (E2E_PG_SWITCH_OWNER_URL)',
);
test.use({ baseURL: BFF });

/** What an operator types; it returns what they see. */
const command = (...args: string[]): string =>
  execFileSync('../tools/e2e/serve.sh', ['switch', '4179', 'sign-in', ...args], {
    encoding: 'utf8',
  });
const user = (page: Page, name: string) =>
  page.getByRole('button', { name: new RegExp(`user menu: ${name}$`) });
const options = async (page: Page): Promise<unknown> =>
  (await page.request.get('/auth/options')).json();
const saved = (page: Page) => page.getByRole('status', { name: 'Save status' });

test('a draft open while sign-in is turned on is saved as Ada, and one while it is turned off as the local user', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  command('off', '--confirm', 'default'); // should an earlier run have stopped in the middle
  await expect.poll(() => options(page)).toMatchObject({ sign_in: false });
  const name = crypto.randomUUID();
  const uid = await createBoard(page.request, `Switch ${name}`, [
    { id: 'a', title: 'Memory', text: 'node_memory_free_bytes', grid: [0, 0, 6, 8] },
  ]);
  const personal = await page.request.post('/api/dash/v1/boards', {
    data: { spec: { title: `Ours ${name}`, panels: [], sections: [] }, folder: 'personal' },
  });
  expect(personal.status()).toBe(201);
  await page.goto(`/t/demo/board/${uid}?${VIEW}`);
  await page.getByRole('button', { name: 'Edit board' }).click();
  await rename(page, 'Memory', 'Free memory');

  await expect.poll(() => command('status')).toContain('nothing stands in the way');
  const said = command('on', '--yes');
  expect(said).toContain('sign-in is on');
  // A number follows the name when the test runs again.
  const folder = /is the folder "(.+)" in Shared/.exec(said)?.[1] ?? '';
  expect(folder).toMatch(/^Personal, before sign-in/);
  await page.keyboard.press('ControlOrMeta+S');
  await expect(veil(page).getByRole('heading', { name: 'Sign in to carry on' })).toBeVisible();
  await expect(veil(page).getByLabel('E-mail')).toHaveValue('');
  await fillIn(page, ADA);
  await expect(veil(page)).toHaveCount(0);
  await expect(saved(page)).toHaveText('Saved');
  let now = await head(page.request, uid);
  expect([now.version, now.updated_by.name]).toEqual([2, ADA.name]);
  await expect(user(page, ADA.name)).toBeVisible();

  // Ben finds what was in the Personal area that everybody had, and an empty one of his own.
  const other = await browser.newContext({ baseURL: BFF });
  const bens = await other.newPage();
  await signIn(bens, BEN, '/t/demo/boards');
  const tree = bens.getByRole('tree');
  await tree.getByRole('treeitem', { name: folder, exact: true }).click();
  await expect(bens.getByRole('link', { name: `Ours ${name}` }).first()).toBeVisible();
  await expect(bens.locator('[data-not-private]')).toHaveCount(0);
  await other.close();

  await page.goto(`/t/demo/board/${uid}?${VIEW}`);
  await page.getByRole('button', { name: 'Edit board' }).click();
  await rename(page, 'Free memory', 'Memory left');
  expect(command('off', '--confirm', 'default')).toContain('sign-in is off');
  // Until the server has read the switch it may still save as Ada.
  await expect.poll(() => options(page)).toMatchObject({ sign_in: false });
  await page.keyboard.press('ControlOrMeta+S');
  await expect(veil(page).getByRole('heading', { name: 'Sign-in was turned off' })).toBeVisible();
  await veil(page).getByRole('button', { name: 'Continue as the local user' }).click();
  await expect(veil(page)).toHaveCount(0);
  await expect(saved(page)).toHaveText('Saved');
  now = await head(page.request, uid);
  expect([now.version, now.updated_by.name]).toEqual([3, 'Local user']);
});

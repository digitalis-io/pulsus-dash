/** `e2e:users-page` (#60 §7): what an administrator does there holds in the other person's browser. */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { ADA, NEEDS_SIGN_IN, NO_SIGN_IN, signIn, SIGN_IN_BFF, VIC } from './signIn.ts';

const USERS = '/t/demo/admin/users';
const row = (page: Page, mail: string) => page.locator(`tr[data-user="${mail}"]`);

async function choose(page: Page, name: string, item: string): Promise<void> {
  await page.getByRole('button', { name: `Actions for ${name}` }).click();
  await page.getByRole('menuitem', { name: item }).click();
}
async function axe(page: Page): Promise<void> {
  // What still fades in has not its own contrast yet.
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        // A list's fade (VL-029) follows its scroll position and never finishes.
        .filter((a) => a.timeline === document.timeline)
        .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => undefined)),
    ).then(() => undefined),
  );
  // React Aria announces a text by a node that points at it, which may have gone by then.
  const r = await new AxeBuilder({ page })
    .exclude('[data-live-announcer]')
    .withTags(['wcag2a', 'wcag2aa', 'wcag22aa'])
    .analyze();
  expect(r.violations.map((v) => [v.id, v.nodes.map((n) => [n.target, n.html])])).toEqual([]);
}

test.describe('e2e:users-page', () => {
  test.skip(NO_SIGN_IN, NEEDS_SIGN_IN);
  test.use({ baseURL: SIGN_IN_BFF });

  test('add, first sign-in, another role, disabled', async ({ page, browser }) => {
    test.setTimeout(90_000);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });
    const name = `Cleo ${crypto.randomUUID().slice(0, 8)}`;
    const mail = `${name.replace(' ', '-').toLowerCase()}@example.org`;
    const own = 'harbour-lantern-91-violet';

    await signIn(page, ADA, '/t/demo/admin');
    await page.getByRole('link', { name: 'Manage users' }).click();
    await expect(page).toHaveURL(/\/admin\/users\?/);
    await expect(row(page, ADA.email)).toContainText('Last administrator');
    await axe(page);

    await page.getByRole('button', { name: 'Add user' }).click();
    const form = page.getByRole('dialog', { name: 'Add user' });
    await expect(form.getByLabel('E-mail')).toBeFocused();
    await form.getByLabel('E-mail').fill(mail);
    await form.getByLabel('Name').fill(name);
    await form.getByLabel('Your own password').fill(ADA.password);
    await axe(page);
    await page.keyboard.press('Enter');
    const secret = page.getByLabel(`Temporary password of ${name}`);
    await expect(secret).toBeVisible();
    const temporary = (await secret.textContent()) ?? '';
    // Compared as a boolean, so that no report prints it.
    expect(/^[0-9a-z]{20}$/.test(temporary)).toBe(true);
    await axe(page);
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(row(page, mail)).toContainText('Temporary password');
    expect((await page.content()).includes(temporary)).toBe(false);

    // Her own browser: the form asks for a password of her own in the same step.
    const context = await browser.newContext({ baseURL: SIGN_IN_BFF });
    const hers = await context.newPage();
    await hers.goto(USERS);
    await hers.getByLabel('E-mail').fill(mail);
    await hers.getByLabel('Password', { exact: true }).fill(temporary);
    await hers.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(hers.getByRole('heading', { name: 'Choose your password' })).toBeVisible();
    await hers.getByLabel('New password', { exact: true }).fill(own);
    await hers.getByLabel('New password again').fill(own);
    await hers.keyboard.press('Enter');
    await hers.locator('html[data-shell-ready="true"]').waitFor();
    await expect(hers.getByText('This page needs the role Admin')).toBeVisible();

    // Ada's list is from before that: the first press changes nothing and says so, the second does it.
    const menuButton = page.getByRole('button', { name: `Actions for ${name}` });
    await choose(page, name, 'Edit…');
    const edit = page.getByRole('dialog', { name: 'Edit user' });
    await edit.getByText('Admin', { exact: true }).click();
    await expect(edit.getByRole('radio', { name: 'Admin' })).toBeChecked();
    const mine = edit.getByLabel('Your own password');
    await mine.fill('not-my-password');
    await edit.getByRole('button', { name: 'Save' }).click();
    // It may be told of the password that she has chosen first.
    const wrong = edit.getByText('That isn’t your password.');
    await expect(wrong).toBeVisible();
    await expect(mine).toBeFocused();
    await axe(page);
    await mine.fill(ADA.password);
    await edit.getByRole('button', { name: 'Save' }).click();
    const told = edit.getByText('They have a password of their own now.');
    await expect(told.or(page.getByText(`${name} was changed.`))).toBeVisible();
    if (await told.isVisible()) await edit.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText(`${name} was changed.`)).toBeVisible();
    await expect(edit).toHaveCount(0);
    await expect(menuButton).toBeFocused();
    await expect(row(page, mail)).toContainText('Admin');
    await expect(row(page, ADA.email)).not.toContainText('Last administrator');
    await hers.reload();
    await expect(row(hers, mail)).toContainText('You');

    // A board of her own, which Ada learns the number of and nothing else.
    const made = await context.request.post('/api/dash/v1/boards', {
      data: {
        spec: { title: `Hers ${name}`, panels: [], sections: [] },
        folder: 'personal',
      },
    });
    expect(made.status()).toBe(201);
    const { uid } = (await made.json()) as { uid: string };
    expect((await page.request.get(`/api/dash/v1/boards/${uid}`)).status()).toBe(404);
    await page.reload();

    await choose(page, name, 'Disable…');
    const disable = page.getByRole('dialog', { name: 'Disable user' });
    await disable.getByLabel('Your own password').fill(ADA.password); // she is an administrator
    await disable.getByRole('button', { name: 'Disable' }).click();
    await expect(row(page, mail)).toContainText('Disabled');
    await expect(row(page, ADA.email)).toContainText('Last administrator');
    await hers.getByRole('button', { name: 'Add user' }).click();
    await hers.keyboard.press('Escape');
    await hers.reload();
    await expect(hers.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await context.close();

    await expect(row(page, mail)).toContainText('1 Personal board');
    await choose(page, name, 'Move their boards to Shared…');
    const move = page.getByRole('dialog', { name: 'Move boards to Shared' });
    await axe(page);
    await move.getByRole('button', { name: 'Move to Shared' }).click();
    await expect(page.getByText(`in the folder “From ${name}”`)).toBeVisible();
    await expect(row(page, mail)).not.toContainText('Personal board');
    await page.goto(`/t/demo/board/${uid}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(`Hers ${name}`);
    // A refused save is an answer, not an error of the page.
    expect(errors.filter((e) => !/status of 40[09]/.test(e))).toEqual([]);
  });

  test('not for a viewer, and no way there', async ({ page }) => {
    await signIn(page, VIC, USERS);
    await expect(page.getByText('This page needs the role Admin')).toBeVisible();
    const menu = page.getByRole('navigation', { name: 'Main' });
    await expect(menu.getByRole('link', { name: 'Rules' })).toBeVisible();
    await expect(menu.getByRole('link', { name: 'Admin' })).toHaveCount(0);
  });
});

test.describe('e2e:users-page, sign-in off', () => {
  test.use({ baseURL: 'http://localhost:4174' });

  test('nobody is listed, nothing can be done, and the Admin page is as it was', async ({
    page,
  }) => {
    await page.goto('/t/demo/admin');
    await expect(page.getByText('Sign-in is not configured')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Manage users' })).toHaveCount(0);
    await page.goto(USERS);
    await expect(page.getByText('Sign-in is off')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add user' })).toHaveCount(0);
    await axe(page);
  });
});

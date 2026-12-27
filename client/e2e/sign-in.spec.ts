import { expect, test, type Page } from '@playwright/test';
import {
  ADA,
  BEN,
  endSession,
  fillIn,
  NEEDS_SIGN_IN,
  NO_SIGN_IN,
  SESSION,
  signIn,
  SIGN_IN_BFF,
  SIGN_IN_DEV,
  VIC,
} from './signIn.ts';

test.skip(NO_SIGN_IN, NEEDS_SIGN_IN);
test.use({ baseURL: SIGN_IN_BFF });

const RULES = '/t/demo/alerts/rules?from=now-3h&to=now&refresh=off&kind=metric#part';
/** The path, the search and the fragment. */
const at = (page: Page): string => page.url().replace(/^https?:\/\/[^/]+/, '');
/** Everything the page logs as an error, a CSP report among it; a 401 is an answer here. */
function errorsOf(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of (401|403|400)/.test(m.text())) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}

test.describe('e2e:sign-in', () => {
  test('at a deep link: the form there, then the page, with its search and fragment', async ({
    page,
    context,
  }) => {
    const errors = errorsOf(page);
    const reports: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('csp-report')) reports.push(r.url());
    });
    await page.goto(RULES);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(page.getByLabel('E-mail')).toBeFocused();
    expect(at(page)).toBe(RULES);

    await fillIn(page, ADA, 'not her password');
    await expect(page.getByText('E-mail or password is wrong.')).toBeVisible();
    await expect(page.getByLabel('Password', { exact: true })).toBeFocused();
    expect((await context.cookies()).map((c) => c.name)).toEqual([]);

    await page.keyboard.type(ADA.password);
    await page.keyboard.press('Enter');
    await page.locator('html[data-shell-ready="true"]').waitFor();
    expect(at(page)).toBe(RULES);
    await expect(page.getByRole('button', { name: 'AO, user menu: Ada Okafor' })).toBeVisible();

    const cookie = (await context.cookies()).find((c) => c.name === SESSION);
    expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax', path: '/' });
    expect(await page.evaluate(() => document.cookie)).toBe('');
    expect(errors).toEqual([]);
    expect(reports).toEqual([]);
  });

  test('on the loopback address the cookies hold too', async ({ page }) => {
    await signIn(page, ADA, SIGN_IN_BFF.replace('localhost', '127.0.0.1'));
    await page.reload();
    await page.locator('html[data-shell-ready="true"]').waitFor();
  });

  test('a page open in two tabs: signing in in one opens the other', async ({ page, context }) => {
    const other = await context.newPage();
    await other.goto('/t/demo/admin');
    await expect(other.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await signIn(page, ADA, '/');
    await other.locator('html[data-shell-ready="true"]').waitFor();
    expect(at(other)).toMatch(/^\/t\/demo\/admin/);
  });

  test('a viewer is offered nothing to change', async ({ page }) => {
    await signIn(page, VIC, '/');
    const menu = page.getByRole('navigation', { name: 'Main' });
    await expect(menu.getByRole('link', { name: 'Rules' })).toBeVisible();
    for (const name of ['Routing', 'Contact points', 'Admin'])
      await expect(menu.getByRole('link', { name })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'New board' })).toHaveCount(0);
    await page.goto('/t/demo/alerts/routing');
    await expect(page.getByText('This page needs the role Editor')).toBeVisible();
  });
});

test.describe('e2e:sign-in-dev-server', () => {
  test.use({ baseURL: SIGN_IN_DEV });
  test('the form in the application: one load, and one reload once signed in', async ({ page }) => {
    let loads = 0;
    page.on('load', () => (loads += 1));
    await page.goto('/t/demo/boards');
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await page.waitForTimeout(1500);
    expect(loads).toBe(1);
    await fillIn(page, ADA);
    await page.locator('html[data-shell-ready="true"]').waitFor();
    await page.waitForTimeout(500);
    expect(loads).toBe(2);
  });
});

test.describe('e2e:sign-out-leaves-nothing', () => {
  test('the other tab, Back and the storage hold nothing of the user', async ({
    page,
    context,
  }) => {
    await signIn(page, ADA, '/t/demo/boards');
    await page.evaluate(() => {
      localStorage.setItem('pulsus-dash.theme', 'light');
      localStorage.setItem('pulsus-dash.alerts.ownerTeam', 'payments');
      sessionStorage.setItem('pulsus-dash.editor.splits', '{}');
    });
    const other = await context.newPage();
    await other.goto('/t/demo/admin');
    await other.locator('html[data-shell-ready="true"]').waitFor();
    await page.goto('/t/demo/alerts/rules');
    await page.locator('html[data-shell-ready="true"]').waitFor();

    await page.getByRole('button', { name: /user menu: Ada Okafor$/ }).click();
    await page.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(other.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    expect((await context.cookies()).filter((c) => c.name === SESSION)).toEqual([]);
    const kept = await page.evaluate(() => [
      Object.keys(localStorage).sort(),
      Object.keys(sessionStorage),
    ]);
    expect(kept).toEqual([['pulsus-dash.theme'], []]);

    await page.goBack();
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(page.getByText('Ada Okafor')).toHaveCount(0);
  });

  test('a page without unsaved changes goes to the form when its session has ended', async ({
    page,
    context,
  }) => {
    await signIn(page, BEN, '/t/demo/boards');
    await endSession(context);
    await page.getByRole('link', { name: 'Rules' }).click();
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await fillIn(page, BEN);
    await page.locator('html[data-shell-ready="true"]').waitFor();
    expect(at(page)).toMatch(/^\/t\/demo\/alerts\/rules/);
  });
});

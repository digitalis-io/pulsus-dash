/** `golden:sign-in` (#60): the sign-in page and the card over a page, in both themes and three sizes. */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { ADA, fillIn, NEEDS_SIGN_IN, NO_SIGN_IN, SIGN_IN_BFF, signIn } from './signIn.ts';

test.skip(NO_SIGN_IN, NEEDS_SIGN_IN);
// The scene stands still under reduced motion.
test.use({ baseURL: SIGN_IN_BFF, contextOptions: { reducedMotion: 'reduce' } });

const SIZES = {
  desktop: { width: 1440, height: 900 },
  phone: { width: 390, height: 844 },
  'phone-keyboard': { width: 390, height: 480 },
} as const;

async function open(page: Page, theme: string, size: keyof typeof SIZES): Promise<void> {
  await page.setViewportSize(SIZES[size]);
  await page.addInitScript((t) => {
    localStorage.setItem('pulsus-dash.theme', t);
  }, theme);
  await page.goto('/t/demo/boards');
  await page.getByLabel('E-mail').waitFor();
  await page.evaluate(() => document.fonts.ready);
}
const shot = (page: Page, name: string) =>
  expect(page).toHaveScreenshot(`${name}.png`, { caret: 'hide' });
/** An answer of the server, without its limits. */
const answer = (page: Page, status: number, reason: string, headers = {}) =>
  page.route('**/auth/password', (r) =>
    r.fulfill({ status, headers, json: { error: { code: 'x', message: '', hint: { reason } } } }),
  );
async function axe(page: Page): Promise<void> {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
  expect(r.violations.map((v) => [v.id, v.nodes.map((n) => n.target)])).toEqual([]);
}

for (const theme of ['dark', 'light'] as const) {
  test.describe(`golden:sign-in ${theme}`, () => {
    for (const size of ['desktop', 'phone', 'phone-keyboard'] as const) {
      test(`the page, ${size}`, async ({ page }) => {
        await open(page, theme, size);
        await shot(page, `page-${size}-${theme}`);
        await axe(page);
      });
    }

    test('wrong, and a wait', async ({ page }) => {
      await open(page, theme, 'desktop');
      await answer(page, 401, 'sign_in.failed');
      await fillIn(page, ADA);
      await expect(page.getByText('E-mail or password is wrong.')).toBeVisible();
      await axe(page);
      await shot(page, `wrong-${theme}`);
      await page.unroute('**/auth/password');
      await answer(page, 429, 'sign_in.throttled', { 'Retry-After': '840' });
      await page.clock.setFixedTime(new Date()); // after 5 s the button is on again
      await fillIn(page, ADA);
      await expect(page.getByRole('button', { name: 'Sign in' })).toBeDisabled();
      await shot(page, `wait-${theme}`);
    });

    for (const size of ['desktop', 'phone'] as const) {
      test(`an own password, ${size}`, async ({ page }) => {
        await open(page, theme, size);
        await answer(page, 403, 'password.change_required');
        await fillIn(page, ADA);
        await expect(page.getByRole('heading', { name: 'Choose your password' })).toBeVisible();
        await axe(page);
        await shot(page, `own-${size}-${theme}`);
      });
    }

    test('no administrator yet', async ({ page }) => {
      await page.route('**/auth/options', (r) =>
        r.fulfill({ json: { sign_in: true, ready: false } }),
      );
      await page.setViewportSize(SIZES.desktop);
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await page.goto('/');
      await expect(page.getByRole('heading', { name: 'No administrator yet' })).toBeVisible();
      await axe(page);
      await shot(page, `nobody-${theme}`);
    });

    for (const size of ['desktop', 'phone'] as const) {
      test(`over a page with unsaved changes, ${size}`, async ({ page, context }) => {
        await page.addInitScript((t) => {
          localStorage.setItem('pulsus-dash.theme', t);
        }, theme);
        await signIn(page, ADA, '/t/demo/alerts/rules/new');
        await page.setViewportSize(SIZES[size]);
        await page.getByRole('textbox', { name: 'Title' }).fill('Checkout is slow');
        await context.clearCookies();
        await page.getByRole('textbox', { name: 'Query A' }).click();
        await page.keyboard.insertText('up');
        await page.keyboard.press('Shift+Enter');
        await expect(page.getByRole('heading', { name: 'Signed out' })).toBeVisible();
        await axe(page);
        await shot(page, `veil-${size}-${theme}`);
        await page.getByRole('button', { name: 'Use another account' }).click();
        await shot(page, `veil-ask-${size}-${theme}`);
      });
    }

    test('change password', async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await signIn(page, ADA, '/t/demo/boards');
      await page.setViewportSize(SIZES.desktop);
      await page.getByRole('button', { name: /user menu: Ada Okafor$/ }).click();
      const menu = page.getByRole('menu');
      await expect(menu.getByRole('menuitem', { name: 'Sign out everywhere' })).toBeVisible();
      await expect(page.locator('[data-trigger="MenuTrigger"]')).toHaveScreenshot(
        `menu-${theme}.png`,
      );
      await menu.getByRole('menuitem', { name: 'Change password…' }).click();
      const dialog = page.getByRole('dialog', { name: 'Change password' });
      await expect(dialog.getByLabel('Current password')).toBeVisible();
      await axe(page);
      await expect(dialog).toHaveScreenshot(`change-password-${theme}.png`);
    });
  });
}

/** `golden:users` (#60): the Users page and its dialogs, in both themes and on a phone. The server's answers are fixed. */
import { expect, test, type Page } from '@playwright/test';
import { emptyMenu } from './emptyMenu.ts';
import { ADA, NEEDS_SIGN_IN, NO_SIGN_IN, signIn, SIGN_IN_BFF } from './signIn.ts';

test.skip(NO_SIGN_IN, NEEDS_SIGN_IN);
test.use({ baseURL: SIGN_IN_BFF, contextOptions: { reducedMotion: 'reduce' } });

const NOW = new Date('2026-12-27T14:05:00Z');
const person = (id: string, name: string, role: string, over: object = {}) => ({
  id,
  name,
  email: `${(name.split(' ')[0] ?? id).toLowerCase()}@example.org`,
  role,
  active: true,
  password: 'own',
  createdAt: '2026-10-01T09:00:00Z',
  lastSignInAt: '2026-12-22T08:41:00Z',
  etag: '1',
  ...over,
});
const BEN = person('u-ben', 'Ben Falk', 'editor', { lastSignInAt: '2026-12-27T13:52:00Z' });
const people = (ada: string) => [
  person(ada, 'Ada Okafor', 'admin', { lastSignInAt: '2026-12-27T14:04:20Z', kept: 'last_admin' }),
  BEN,
  person('u-cleo', 'Cleo Marsh', 'responder', {
    password: 'temporary',
    temporaryUntil: '2026-12-30T11:20:00Z',
    lastSignInAt: undefined,
  }),
  person('u-edie', 'Edie Stone', 'editor'),
  person('u-max', 'Maximiliane von Hohenstein-Wolfenbüttel', 'viewer', {
    email: 'maximiliane.von-hohenstein-wolfenbuettel@operations.example.org',
    password: 'expired',
    temporaryUntil: '2026-12-20T11:20:00Z',
    lastSignInAt: '2026-06-02T07:15:00Z',
  }),
  person('u-rae', 'Rae Lind', 'responder', { lastSignInAt: '2026-12-24T18:30:00Z' }),
  person('u-dora', 'Dora Holt', 'editor', {
    active: false,
    lastSignInAt: '2026-09-11T10:00:00Z',
    personalBoards: 12,
  }),
];

async function open(page: Page, theme: string, size: { width: number; height: number }) {
  await page.addInitScript(
    ([t, menu]) => {
      localStorage.setItem('pulsus-dash.theme', t);
      if (sessionStorage.getItem('menu') === null)
        localStorage.setItem('pulsus-dash.sidebar', menu);
      sessionStorage.setItem('menu', 'set');
    },
    [theme, size.width < 600 ? 'collapsed' : 'expanded'] as const,
  );
  await emptyMenu(page, true);
  await signIn(page, ADA, '/t/demo/boards');
  const boot = (await (await page.request.get('/api/dash/v1/bootstrap')).json()) as {
    principal: { id: string };
  };
  await page.route('**/api/dash/v1/users', (r) =>
    r.fulfill({ json: { items: people(boot.principal.id) } }),
  );
  await page.clock.setFixedTime(NOW);
  await page.setViewportSize(size);
  await page.goto('/t/demo/admin/users');
  await page.getByRole('table').waitFor();
  await page.evaluate(() => document.fonts.ready);
}
const shot = (page: Page, name: string) =>
  expect(page).toHaveScreenshot(`${name}.png`, { caret: 'hide' });
async function choose(page: Page, name: string, item: string): Promise<void> {
  await page.getByRole('button', { name: `Actions for ${name}` }).click();
  await page.getByRole('menuitem', { name: item }).click();
}

const SIZES = {
  desktop: { width: 1440, height: 900 },
  phone: { width: 390, height: 844 },
  low: { width: 844, height: 390 },
} as const;

for (const theme of ['dark', 'light'] as const) {
  for (const size of ['desktop', 'phone', 'low'] as const) {
    test(`golden:users ${theme} ${size}`, async ({ page }) => {
      test.setTimeout(90_000);
      const at = `${size}-${theme}`;
      await open(page, theme, SIZES[size]);
      await shot(page, `list-${at}`);

      await page.getByRole('button', { name: 'Actions for Ada Okafor' }).click();
      await expect(page.getByRole('menuitem', { name: 'Edit…' })).toBeVisible();
      await shot(page, `menu-${at}`);
      await page.keyboard.press('Escape');

      await page.getByRole('button', { name: 'Add user' }).click();
      const add = page.getByRole('dialog', { name: 'Add user' });
      await add.getByRole('button', { name: 'Add user' }).click();
      await expect(add.getByText('Enter an e-mail such as')).toBeVisible();
      await expect(add.getByRole('button', { name: 'Add user' })).toBeInViewport({ ratio: 1 });
      await shot(page, `add-${at}`);
      await page.keyboard.press('Escape');
      await expect(add).toHaveCount(0);

      await page.route('**/api/dash/v1/users/u-ben', (r) =>
        r.fulfill({
          status: 409,
          json: {
            error: { code: 'conflict', message: '', hint: { reason: 'users.changed' } },
            current: { ...BEN, role: 'viewer', etag: '2' },
          },
        }),
      );
      await choose(page, 'Ben Falk', 'Edit…');
      const edit = page.getByRole('dialog', { name: 'Edit user' });
      await edit.getByLabel('Name').fill('Ben Falke');
      await edit.getByRole('button', { name: 'Save' }).click();
      await expect(edit.getByText('The role is now Viewer.')).toBeVisible();
      await shot(page, `edit-${at}`);
      await page.keyboard.press('Escape');
      await expect(edit).toHaveCount(0);

      await choose(page, 'Edie Stone', 'Disable…');
      await expect(page.getByRole('dialog', { name: 'Disable user' })).toBeVisible();
      await shot(page, `disable-${at}`);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);

      // Somebody becomes an administrator: the page asks for the own password.
      await choose(page, 'Edie Stone', 'Edit…');
      await edit.getByText('Admin', { exact: true }).click();
      await edit.getByRole('button', { name: 'Save' }).click();
      await expect(edit.getByText('Enter your own password.')).toBeInViewport({ ratio: 1 });
      await expect(edit.getByRole('button', { name: 'Save' })).toBeInViewport({ ratio: 1 });
      await shot(page, `own-${at}`);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);

      await page.getByRole('button', { name: 'Actions for Dora Holt' }).click();
      await expect(page.getByRole('menuitem', { name: 'Delete their boards…' })).toBeVisible();
      await shot(page, `leaver-menu-${at}`);
      await page.getByRole('menuitem', { name: 'Move their boards to Shared…' }).click();
      await expect(page.getByRole('dialog', { name: 'Move boards to Shared' })).toBeVisible();
      await shot(page, `leaver-${at}`);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);

      await page.route('**/api/dash/v1/users/u-ben/password', (r) =>
        r.fulfill({
          json: {
            user: { ...BEN, password: 'temporary', temporaryUntil: '2026-12-30T14:05:00Z' },
            temporaryPassword: 'onlyforthisgoldentst',
          },
        }),
      );
      await choose(page, 'Ben Falk', 'New temporary password…');
      await page.getByLabel('Your own password').fill('not sent to a server');
      await page.getByRole('button', { name: 'Make password' }).click();
      await expect(page.getByLabel('Temporary password of Ben Falk')).toBeVisible();
      await shot(page, `password-${at}`);
      await page.getByRole('button', { name: 'Done' }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);

      if (size === 'phone') {
        // The menu, a sheet over the page.
        await page.getByRole('button', { name: 'Open menu' }).click();
        await expect(page.getByRole('dialog', { name: 'Menu' }).getByRole('tree')).toBeVisible();
        await shot(page, `list-${at}-menu-open`);
        await page.getByRole('button', { name: 'Close menu' }).click();
        await expect(page.getByRole('dialog')).toHaveCount(0);
      }

      // Somebody else replaced the password of an administrator who was disabled: it is told before they get access back.
      await page.route('**/api/dash/v1/users', (r) =>
        r.fulfill({
          json: {
            items: [
              { ...BEN, passwordResetAt: '2026-11-03T09:12:00Z' },
              person('u-rae', 'Rae Lind', 'admin', {
                active: false,
                password: 'temporary',
                temporaryUntil: '2026-12-30T09:40:00Z',
                passwordResetAt: '2026-12-27T09:40:00Z',
                resetWhileAway: true,
              }),
            ],
          },
        }),
      );
      await page.goto('/t/demo/admin/users');
      await expect(
        page.getByText('Password reset').filter({ visible: true }).first(),
      ).toBeVisible();
      await choose(page, 'Rae Lind', 'Enable…');
      await expect(page.getByText('was replaced by somebody else')).toBeVisible();
      await shot(page, `enable-${at}`);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    });
  }
}

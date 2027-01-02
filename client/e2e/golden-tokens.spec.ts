/** `golden:tokens` (#60 §8): service accounts, everybody's tokens, one's own, and their dialogs, in both themes and on a phone. The answers are fixed. */
import { expect, test, type Page } from '@playwright/test';
import { emptyMenu } from './emptyMenu.ts';
import { ADA, NEEDS_SIGN_IN, NO_SIGN_IN, signIn, SIGN_IN_BFF } from './signIn.ts';

test.skip(NO_SIGN_IN, NEEDS_SIGN_IN);
test.use({ baseURL: SIGN_IN_BFF, contextOptions: { reducedMotion: 'reduce' } });

const NOW = new Date('2026-12-28T14:05:00Z');
const API = '**/api/dash/v1';
const ME = '0197c1f0-6a10-7c3e-9d55-1f0a2b3c4d5e';
const account = (n: number, name: string, role: string, active = true) => ({
  id: `0197c1f0-6a1${String(n)}-7c3e-9d55-1f0a2b3c4d5e`,
  name,
  role,
  active,
  createdAt: '2026-10-01T09:00:00Z',
  etag: '1',
});
const DEPLOY = account(1, 'deploy', 'editor');
const ONCALL = account(2, 'on-call bot', 'responder');
const TERRAFORM = account(3, 'terraform', 'admin');
const accounts = [
  DEPLOY,
  ONCALL,
  account(4, 'reports of the quarter for everybody who has asked for them', 'viewer'),
  TERRAFORM,
  account(5, 'old importer', 'editor', false),
];
const ada = { kind: 'user', id: ME, name: 'Ada Okafor' };
const ben = { kind: 'user', id: 'u-ben', name: 'Ben Falk' };
const of = (a: typeof DEPLOY) => ({ kind: 'service_account', id: a.id, name: a.name });
const token = (id: string, name: string, owner: object, role: string, over: object = {}) => ({
  id,
  name,
  owner,
  role,
  effectiveRole: role,
  last4: `${id}Q${id}7`.slice(0, 4),
  createdAt: '2026-12-01T09:00:00Z',
  createdBy: ada,
  expiresAt: '2027-03-01T09:00:00Z',
  state: 'live',
  ...over,
});
const used = { lastUsedAt: '2026-12-28T13:52:00Z', lastUsedIp: '192.0.2.17' };
const PIPELINE = token('c3', 'pipeline', of(DEPLOY), 'editor', { createdBy: ben });
const tokens = [
  token('a1', 'plan', of(TERRAFORM), 'viewer', { ...used, expiresAt: '2027-01-06T09:00:00Z' }),
  token('b2', 'production', of(TERRAFORM), 'admin', used),
  PIPELINE,
  token('d4', 'laptop', ben, 'editor', {
    effectiveRole: 'viewer',
    createdBy: ben,
    lastUsedAt: '2026-12-19T08:41:00Z',
    lastUsedIp: '2001:db8:85a3::8a2e:370:7334',
  }),
  token('e5', 'by hand', of(ONCALL), 'responder', { createdBy: { kind: 'system', name: '' } }),
  token('f6', 'first try', of(DEPLOY), 'editor', {
    state: 'revoked',
    revokedAt: '2026-12-11T10:00:00Z',
  }),
];
const list = (items: object[]) => ({ items, defaultDays: 90, maxDays: 366 });
const mine = [
  token('g7', 'assistant', ada, 'viewer', used),
  token('h8', 'notebook', ada, 'editor', { expiresAt: '2026-12-29T09:00:00Z' }),
  token('i9', 'old laptop', ada, 'admin', { state: 'expired', expiresAt: '2026-11-02T09:00:00Z' }),
];

async function open(page: Page, theme: string, size: { width: number; height: number }) {
  await page.addInitScript(
    ([t, menu]) => {
      localStorage.setItem('pulsus-dash.theme', t);
      localStorage.setItem('pulsus-dash.sidebar', menu);
    },
    [theme, size.width < 600 ? 'collapsed' : 'expanded'] as const,
  );
  await emptyMenu(page, true);
  await signIn(page, ADA, '/t/demo/boards');
  await page.route(`${API}/service-accounts`, (r) =>
    r.request().method() === 'POST'
      ? r.fulfill({
          status: 409,
          json: {
            error: { code: 'conflict', message: '', hint: { reason: 'service_accounts.exists' } },
            current: TERRAFORM,
          },
        })
      : r.fulfill({ json: { items: accounts } }),
  );
  await page.route(`${API}/tokens`, (r) => r.fulfill({ json: list(tokens) }));
  await page.route(`${API}/me/tokens`, (r) => r.fulfill({ json: list(mine) }));
  await page.route(`${API}/service-accounts/*/tokens`, (r) =>
    r.fulfill({
      status: 201,
      // Put together here, so that no scanner takes it for a real one.
      json: {
        token: PIPELINE,
        secret: ['pulsus', 'sa', 'only4this2Golden'.repeat(3) + 'Z'].join('_'),
      },
    }),
  );
  await page.clock.setFixedTime(NOW);
  await page.setViewportSize(size);
  await page.goto('/t/demo/admin/users?view=accounts');
  await page.getByRole('table').waitFor();
  await page.evaluate(() => document.fonts.ready);
}
async function shot(page: Page, name: string): Promise<void> {
  // A click scrolls the page as far as it needs to, not always the same; a dialog's own scroll is part of the picture.
  await page.evaluate(() => {
    for (const x of document.querySelectorAll('*')) {
      if (x.scrollTop > 0 && x.closest('[role="dialog"]') === null) x.scrollTop = 0;
    }
  });
  await expect(page).toHaveScreenshot(`${name}.png`, { caret: 'hide' });
}
async function choose(page: Page, name: string, item: string): Promise<void> {
  await page.getByRole('button', { name: `Actions for ${name}` }).click();
  await page.getByRole('menuitem', { name: item }).click();
}
async function closed(page: Page): Promise<void> {
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

const SIZES = {
  desktop: { width: 1440, height: 900 },
  phone: { width: 390, height: 844 },
} as const;

for (const theme of ['dark', 'light'] as const) {
  for (const size of ['desktop', 'phone'] as const) {
    test(`golden:tokens ${theme} ${size}`, async ({ page }) => {
      test.setTimeout(90_000);
      const at = `${size}-${theme}`;
      await open(page, theme, SIZES[size]);
      await shot(page, `accounts-${at}`);
      await page.getByRole('button', { name: 'deploy', exact: true }).click();
      await page.getByRole('button', { name: 'terraform', exact: true }).click();
      await shot(page, `accounts-open-${at}`);

      await page.getByRole('button', { name: 'Add service account' }).click();
      const add = page.getByRole('dialog', { name: 'Add service account' });
      await add.getByLabel('Name').fill('Terraform');
      await add.getByRole('button', { name: 'Add', exact: true }).click();
      await expect(add.getByRole('button', { name: 'Show it' })).toBeVisible();
      await shot(page, `account-taken-${at}`);
      await closed(page);

      await choose(page, 'terraform', 'Disable…');
      await expect(page.getByRole('dialog', { name: 'Disable service account' })).toBeVisible();
      await shot(page, `account-disable-${at}`);
      await closed(page);

      await choose(page, 'deploy', 'New token…');
      const form = page.getByRole('dialog', { name: 'New token' });
      await form.getByLabel('Name').fill('pipeline');
      await form.getByRole('button', { name: 'Make token' }).click();
      await expect(form.getByText('Enter your own password.')).toBeInViewport({ ratio: 1 });
      await expect(form.getByRole('button', { name: 'Make token' })).toBeInViewport({ ratio: 1 });
      await shot(page, `new-${at}`);
      await form.getByLabel('Your own password').fill('not sent to a server');
      await form.getByRole('button', { name: 'Make token' }).click();
      const once = page.getByRole('dialog', { name: 'Copy the token now' });
      await expect(once.getByLabel('The token pipeline')).toBeVisible();
      await shot(page, `once-${at}`);
      await page.keyboard.press('Escape');
      await expect(once.getByText('You haven’t copied the token.')).toBeVisible();
      await shot(page, `once-leave-${at}`);
      await once.getByRole('button', { name: 'Close without it' }).click();
      await expect(once).toHaveCount(0);

      await page.getByRole('radio', { name: 'All tokens' }).click();
      await page.locator('tr[data-token="laptop"]').waitFor();
      await shot(page, `tokens-${at}`);
      await choose(page, 'laptop', 'Revoke…');
      await expect(page.getByRole('dialog', { name: 'Revoke token' })).toBeVisible();
      await shot(page, `revoke-${at}`);
      await closed(page);

      await page.getByRole('button', { name: /user menu/ }).click();
      await page.getByRole('menuitem', { name: 'Access tokens…' }).click();
      await expect(page.getByRole('list', { name: 'Access tokens' })).toBeVisible();
      await shot(page, `mine-${at}`);
      await closed(page);

      // After a new password for somebody: what they made goes on.
      await page.route(`${API}/users`, (r) =>
        r.fulfill({ json: { items: [{ ...BEN, password: 'own' }] } }),
      );
      await page.route(`${API}/users/u-ben/password`, (r) =>
        r.fulfill({
          json: {
            user: { ...BEN, password: 'temporary', temporaryUntil: '2026-12-31T14:05:00Z' },
            temporaryPassword: 'onlyforthisgoldentst',
            madeTokens: [PIPELINE],
          },
        }),
      );
      await page.getByRole('radio', { name: 'People' }).click();
      await choose(page, 'Ben Falk', 'New temporary password…');
      await page.getByLabel('Your own password').fill('not sent to a server');
      await page.getByRole('button', { name: 'Make password' }).click();
      await expect(page.getByRole('button', { name: 'Revoke pipeline…' })).toBeVisible();
      await shot(page, `made-${at}`);
      await page.getByRole('button', { name: 'Done' }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);

      await page.route(`${API}/service-accounts`, (r) => r.fulfill({ json: { items: [] } }));
      await page.getByRole('radio', { name: 'Service accounts' }).click();
      await expect(page.getByText('No service accounts yet')).toBeVisible();
      await shot(page, `accounts-empty-${at}`);
      const off = { code: 'conflict', message: '', hint: { reason: 'sign_in.off' } };
      await page.route(`${API}/tokens`, (r) => r.fulfill({ status: 409, json: { error: off } }));
      await page.goto('/t/demo/admin/users?view=tokens');
      await expect(page.getByText('Sign-in is off')).toBeVisible();
      await shot(page, `off-${at}`);
    });
  }
}

const BEN = {
  id: 'u-ben',
  name: 'Ben Falk',
  email: 'ben@example.org',
  role: 'editor',
  active: true,
  createdAt: '2026-10-01T09:00:00Z',
  lastSignInAt: '2026-12-27T13:52:00Z',
  etag: '1',
};

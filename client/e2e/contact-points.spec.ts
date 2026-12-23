/**
 * `e2e:contact-points` (#763 §5.3; ALR-060, ALR-062): the list and the editor against the http-mode
 * BFF: a point with every kind made in the app and read back, server errors on their fields, and
 * another writer's save. Chromium only (`chromiumOnly`).
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import {
  CP_API,
  createPoint,
  getPoint,
  hookUrl,
  jiraPath,
  jiraUrl,
  randomId,
  removePoint,
  testPosts,
} from './contactPointApi.ts';

const ROOM = '/t/demo/alerts/contact-points';
const card = (page: Page, kind: RegExp) => page.getByRole('group', { name: kind });

/** A P-256 point and an auth secret in the form a browser gives them: public example values. */
const P256DH =
  'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM';
const AUTH = 'tBHItJI5svbpez7KI4CCXg';

test.describe('e2e:contact-points (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let made: string | null = null;
  test.afterEach(async ({ request }) => {
    if (made !== null) await removePoint(request, made);
    made = null;
  });

  test('every kind is created, read back and found', async ({ page, request }) => {
    test.setTimeout(90_000);
    const id = randomId();
    await page.goto(`${ROOM}/new`);
    await page.getByRole('textbox', { name: 'Name' }).fill(`All kinds ${id}`);
    const field = async (kind: RegExp, label: string, text: string): Promise<void> => {
      await card(page, kind).getByLabel(label, { exact: true }).fill(text);
    };
    const add = async (kind: string): Promise<void> => {
      await page.getByRole('button', { name: 'Add integration' }).click();
      await page.getByRole('menuitem', { name: new RegExp(`^${kind}`) }).click();
    };
    await page.getByRole('button', { name: /^Slack/ }).click();
    await field(/^Slack/, 'Webhook URL', hookUrl(200, id));
    // Never the default here: another spec's first point is (§5.3).
    const isDefault = page.getByRole('checkbox', { name: /^Default/ });
    if (await isDefault.isChecked()) await page.getByText('Default', { exact: true }).click();
    await expect(isDefault).not.toBeChecked();

    await add('Microsoft Teams');
    await field(/^Microsoft Teams/, 'Webhook URL', 'https://flow.example.test/run?sig=secret');
    await add('PagerDuty');
    await field(/^PagerDuty/, 'Integration key', 'R0123456789abcdefABCDEF012345678');
    await add('incident.io');
    await field(
      /^incident\.io/,
      'Alert source URL',
      'https://api.incident.io/v2/alert_events/http/01J8Z3K4M5N6P7Q8R9S0T1V2W3',
    );
    await field(/^incident\.io/, 'Token', 'source-token-0123456789');
    await add('Jira');
    await field(/^Jira/, 'Site URL', 'https://your-site.example.test');
    await field(/^Jira/, 'Account email', 'alerts@example.test');
    await field(/^Jira/, 'API token', 'jira-token-0123456789');
    await field(/^Jira/, 'Project key', 'OPS');
    await add('Email');
    await field(/^Email/, 'To', 'oncall@example.test, lead@example.test');
    await field(/^Email/, 'From', 'alerts@example.test');
    await field(/^Email/, 'SMTP server', 'smtp.example.test');
    await card(page, /^Email/)
      .getByText('Sign in to the server')
      .click();
    await field(/^Email/, 'User name', 'mailer');
    await field(/^Email/, 'Password', 'mail-password-0123');
    await add('Webhook');
    await field(/^Webhook/, 'URL', hookUrl(200, id));
    await card(page, /^Webhook/)
      .getByRole('button', { name: /Authentication/ })
      .click();
    await page.getByRole('option', { name: 'Bearer token' }).click();
    await field(/^Webhook/, 'Token', 'token-0123456789');
    await card(page, /^Webhook/)
      .getByRole('button', { name: 'Add header' })
      .click();
    await field(/^Webhook/, 'Header 1 name', 'X-Key');
    await card(page, /^Webhook/)
      .getByText('Secret', { exact: true })
      .click();
    await field(/^Webhook/, 'Header 1 value', 'header-secret');
    await add('Web push');
    await field(/^Web push/, 'Endpoint', 'https://push.example.test/abc');
    await field(/^Web push/, 'Public key (p256dh)', P256DH);
    await field(/^Web push/, 'Auth secret', AUTH);

    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${ROOM}/[0-9a-z]{12}`));
    made = new URL(page.url()).pathname.split('/').at(-1) ?? null;
    await page.reload();
    for (const [kind, summary] of [
      [/^Slack/, /Incoming webhook · ends/],
      [/^Microsoft Teams/, /Workflows webhook/],
      [/^PagerDuty/, /US region · severity auto/],
      [/^incident\.io/, /HTTP alert source · ends 6789/],
      [/^Jira/, /OPS · Task · ends 6789/],
      [/^Email/, /oncall@example\.test \+1/],
      [/^Webhook/, /POST · Bearer/],
      [/^Web push/, /Browser subscription/],
    ] as const) {
      await expect(card(page, kind)).toContainText(summary);
    }
    // Every secret is saved: 12 of them, and none is readable.
    for (const kind of [
      /^Slack/,
      /^Microsoft Teams/,
      /^PagerDuty/,
      /^incident\.io/,
      /^Jira/,
      /^Email/,
      /^Webhook/,
      /^Web push/,
    ]) {
      await card(page, kind).getByRole('button', { name: kind, expanded: false }).click();
    }
    await expect(page.getByText(/^Saved(, ends .{4})?$/)).toHaveCount(12);
    const stored = JSON.stringify(await getPoint(request, made ?? ''));
    for (const s of [
      'sig=secret',
      'mail-password',
      'token-0123',
      'source-token',
      'jira-token',
      'header-secret',
      'R0123456789',
      AUTH,
    ]) {
      expect(stored).not.toContain(s);
    }
    // The source's URL is a plain setting: it is read back. With another one the server refuses the
    // saved token, and the field opens for a new one.
    const io = card(page, /^incident\.io/);
    const url = io.getByLabel('Alert source URL');
    await expect(url).toHaveValue(/01J8Z3K4M5N6P7Q8R9S0T1V2W3$/);
    await url.fill('https://api.incident.io/v2/alert_events/http/01J8Z3K4M5N6P7Q8R9S0T1V2W4');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(io.getByText(/^Enter it again: the saved one was set for/)).toBeVisible();
    await io.getByLabel('Token', { exact: true }).fill('source-token-9876543210');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('v2', { exact: true })).toBeVisible();
    await page.goto(ROOM);
    await page.getByRole('searchbox', { name: 'Search contact points' }).fill(id);
    await expect(page.getByRole('link', { name: `All kinds ${id}` })).toBeVisible();
  });

  // #757: the project wants a field that the form does not have; the answer names it.
  test('Jira names the field it misses; with it the test makes a ticket', async ({
    page,
    request,
  }) => {
    const id = randomId();
    await page.goto(`${ROOM}/new`);
    await page.getByRole('textbox', { name: 'Name' }).fill(`Tickets ${id}`);
    await page.getByRole('button', { name: /^Jira/ }).click();
    const isDefault = page.getByRole('checkbox', { name: /^Default/ });
    if (await isDefault.isChecked()) await page.getByText('Default', { exact: true }).click();
    const jira = card(page, /^Jira/);
    // The warning is there before the press.
    await expect(jira.getByText(/^A test makes a real ticket marked TEST/)).toBeVisible();
    await jira.getByLabel('Site URL', { exact: true }).fill(jiraUrl('customfield_10042', id));
    await jira.getByLabel('Account email', { exact: true }).fill('alerts@example.test');
    await jira.getByLabel('API token', { exact: true }).fill('jira-token-0123456789');
    await jira.getByLabel('Project key', { exact: true }).fill('OPS');
    await jira.getByRole('button', { name: 'Save and send test' }).click();
    await expect(
      jira.getByText(/^Jira did not take the ticket: the field customfield_10042 is missing/),
    ).toBeVisible({ timeout: 20_000 });
    made = new URL(page.url()).pathname.split('/').at(-1) ?? null;

    await jira.getByRole('button', { name: 'Advanced' }).click();
    await jira.getByRole('button', { name: 'Add field' }).click();
    await jira.getByLabel('Field 1 ID').fill('customfield_10042');
    await jira.getByLabel('Field 1 value').fill('{"value": "Platform"}');
    await jira.getByRole('button', { name: 'Save and send test' }).click();
    await expect(
      jira.getByText(/^Jira works: a ticket marked TEST was made and moved/),
    ).toBeVisible({ timeout: 20_000 });
    expect(await testPosts(request, jiraPath('customfield_10042', id))).toBe(2);
  });

  test('server errors land on their fields; another save is a conflict', async ({
    page,
    request,
  }) => {
    const id = randomId();
    made = (
      await createPoint(request, {
        name: `Errors ${id}`,
        integrations: [
          {
            uid: 'e1',
            kind: 'email',
            settings: { host: 'smtp.example.test', from: 'a@example.test', to: ['b@example.test'] },
          },
          { uid: 'w1', kind: 'webhook', settings: { url: { value: hookUrl(200, id) } } },
        ],
      })
    ).uid;
    await page.goto(`${ROOM}/${made}`);
    const email = card(page, /^Email/);
    const hook = card(page, /^Webhook/);
    await email.getByRole('button', { name: /^Email/ }).click();
    await hook.getByRole('button', { name: /^Webhook/ }).click();
    // Both pass the client's checks and fail the server's.
    await email.getByRole('textbox', { name: 'To' }).fill('b@example.test, b@example.test');
    await hook.getByRole('button', { name: 'Add header' }).click();
    await hook.getByLabel('Header 1 name').fill('Host');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    const summary = page.getByRole('alert', { name: '2 things to correct' });
    await expect(summary).toBeFocused();
    await expect(email.getByRole('textbox', { name: 'To' })).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    await expect(hook.getByLabel('Header 1 name')).toHaveAttribute('aria-invalid', 'true');
    await email.getByRole('textbox', { name: 'To' }).fill('c@example.test');
    await hook.getByRole('button', { name: 'Remove header 1' }).click();
    await expect(summary).toHaveCount(0);

    // Another writer saves first.
    const head = await getPoint(request, made);
    const put = await request.put(`${CP_API}/${made}`, {
      headers: { 'If-Match': `"${head.etag}"` },
      data: { ...head, name: `Theirs ${id}`, templates: { title: 'theirs' } },
    });
    expect(put.status(), await put.text()).toBe(200);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: /Someone else saved/ });
    await expect(dialog.getByText(`Name: now “Theirs ${id}”`)).toBeVisible();
    await dialog.getByRole('button', { name: 'Save mine as v3' }).click();
    await expect(page.getByText('v3', { exact: true })).toBeVisible();
    const after = (await getPoint(request, made)) as unknown as Record<string, unknown>;
    expect(after['name']).toBe(`Errors ${id}`);
    expect(after['templates']).toEqual({ title: 'theirs' });
  });
});

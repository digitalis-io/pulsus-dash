/**
 * `e2e:audit-http` (ENT-018, #992), with the server and PostgreSQL, sign-in on: a board that a person makes and a program
 * changes, and that is deleted, is in the log; each filter finds it; the export has the same.
 */
import { readFileSync } from 'node:fs';
import { expect, request as requests, test, type Page } from '@playwright/test';
import { BOARDS_API } from './boardApi.ts';
import { ADA, NEEDS_SIGN_IN, NO_SIGN_IN, signIn, SIGN_IN_BFF } from './signIn.ts';

const ACCOUNTS = '/api/dash/v1/service-accounts';
const rows = (page: Page) => page.locator('[data-entry]');
const spec = (title: string) => ({ title, panels: [], sections: [] });
async function pick(page: Page, chip: RegExp, option: string): Promise<void> {
  await page.getByRole('button', { name: chip }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}
async function unfold(page: Page, text: string): Promise<void> {
  await page
    .getByRole('button', { name: `Show what changed: ${text}` })
    .first()
    .click();
}

test.describe('e2e:audit-http', () => {
  test.skip(NO_SIGN_IN, NEEDS_SIGN_IN);
  test.use({ baseURL: SIGN_IN_BFF });

  test('made, changed and deleted: each filter finds it, and the export has it', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const id = crypto.randomUUID().slice(0, 8);
    const [first, second, robot] = [`Lag ${id}`, `Queues ${id}`, `robot ${id}`];
    await signIn(page, ADA, '/t/demo/admin');
    const made = async (path: string, data: object): Promise<Record<string, unknown>> => {
      const r = await page.request.post(path, { data });
      expect(r.status(), path).toBe(201);
      return (await r.json()) as Record<string, unknown>;
    };
    const { uid } = (await made(BOARDS_API, { spec: spec(first) })) as { uid: string };
    const account = (await made(ACCOUNTS, { name: robot, role: 'editor' })) as { id: string };
    const { secret } = (await made(`${ACCOUNTS}/${account.id}/tokens`, {
      name: `key ${id}`,
      role: 'editor',
      password: ADA.password,
    })) as { secret: string };
    const program = await requests.newContext({
      baseURL: SIGN_IN_BFF,
      extraHTTPHeaders: { Authorization: `Bearer ${secret}` },
    });
    const change = await program.put(`${BOARDS_API}/${uid}`, {
      headers: { 'If-Match': '"1"' },
      data: { spec: spec(second) },
    });
    // A boolean, so that no report prints the token.
    expect(change.ok()).toBe(true);
    await program.dispose();
    const gone = await page.request.delete(`${BOARDS_API}/${uid}`, {
      headers: { 'If-Match': '"2"' },
    });
    expect(gone.ok()).toBe(true);

    await page.getByRole('link', { name: 'Open the audit log' }).click();
    const board = `the board ${second}`;
    await unfold(page, `Deleted ${board}`);
    await page.getByRole('button', { name: 'Only this' }).click();
    await expect(page).toHaveURL(/subject=/);
    // By its name of now, in every entry.
    await expect(rows(page)).toHaveText([
      new RegExp(`Deleted ${board}.*You`),
      new RegExp(`Changed ${board}.*${robot}`),
      new RegExp(`Made ${board}.*You`),
    ]);
    await unfold(page, `Changed ${board}`);
    await expect(rows(page).nth(1)).toContainText(`from ${first} to ${second}`);
    await expect(rows(page).nth(1)).toContainText(`With the access tokenkey ${id}`);
    await expect(rows(page).nth(1).getByRole('link', { name: 'Open' })).toHaveCount(0);

    await pick(page, /^Change /, 'Deleted');
    await expect(rows(page)).toHaveCount(1);
    await pick(page, /^Change /, 'All');
    await pick(page, /^Who /, robot);
    await expect(rows(page)).toHaveText([new RegExp(`Changed ${board}`)]);
    await page.getByRole('button', { name: 'Show everything again' }).click();
    await expect(rows(page)).toHaveCount(1);
    await pick(page, /^Who /, 'All');
    await pick(page, /^Kind /, 'Service accounts');
    await expect(rows(page).first()).toContainText(`Added the service account ${robot}`);

    // By the token, from where tokens are; it ends, and is found all the same.
    await page.goto('/t/demo/admin/users?view=tokens');
    await page.getByRole('button', { name: `Actions for key ${id}` }).click();
    await page.getByRole('menuitem', { name: 'Show in the audit log' }).click();
    await expect(page).toHaveURL(/token=/);
    await expect(rows(page)).toHaveText([new RegExp(`Changed ${board}.*${robot}`)]);

    await page.getByRole('button', { name: 'Export', exact: true }).click();
    const saved = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: 'As a table (CSV)' }).click();
    const lines = readFileSync(await (await saved).path(), 'utf8')
      .trimEnd()
      .split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^id,time,actor_kind/);
    expect(lines[1]).toContain(`board.update,change,board,${uid}`);
    expect(lines[2]).toMatch(/^end,1,+$/);
    expect(lines.join('\n').includes(secret)).toBe(false);

    // The export is an entry too.
    await page.goto('/t/demo/admin/audit?from=now-1h&to=now&kind=organisation');
    await expect(rows(page).first()).toContainText('Exported the audit log');
    await expect(rows(page).first()).toContainText('as a table');
  });

  test('kept for a shorter time: told first, then hidden, seen by another window, and brought back', async ({
    page,
    browser,
  }) => {
    await signIn(page, ADA, '/t/demo/admin');
    const put = (data: object) => page.request.put('/api/dash/v1/retention/audit', { data });
    // Longer needs no question; what a run before left is taken back with it.
    expect((await put({ class: 25 })).status()).toBe(200);
    await page.goto('/t/demo/admin/audit');
    const dialog = page.getByRole('dialog', { name: 'How long the audit log is kept' });
    const choose = async (button: string, months: string): Promise<void> => {
      await page.getByRole('button', { name: button }).click();
      await page.getByRole('button', { name: /Keep entries for/ }).click();
      await page.getByRole('option', { name: `${months} months` }).click();
      await dialog.getByRole('button', { name: `Keep for ${months} months` }).click();
    };
    const sent: unknown[] = [];
    page.on('request', (r) => {
      if (r.method() === 'PUT') sent.push(r.postDataJSON());
    });
    await choose('Keep for 25 months…', '13');
    // No entry of a new database is that old.
    await expect(
      dialog.getByText(/^All entries from before .* \(none now\)\. For 7 days /),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Bring them back…' })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Hide these entries' }).click();
    await expect(
      page.getByText(/^The audit log is kept for 13 months now\. Entries/),
    ).toBeVisible();
    expect(sent).toEqual([
      { class: 13 },
      { class: 13, confirm: expect.stringMatching(/^25@\d+$/) },
    ]);
    await expect(rows(page).first()).toContainText('Changed how long the audit log is kept');
    await expect(rows(page).first()).toContainText('from 25 to 13 months');

    const other = await (await browser.newContext({ baseURL: SIGN_IN_BFF })).newPage();
    await signIn(other, ADA, '/t/demo/admin/audit');
    await expect(other.getByText(/^Entries from before .* are hidden/)).toBeVisible();

    await choose('Bring them back…', '25');
    await expect(page.getByText('The audit log is kept for 25 months now.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Bring them back…' })).toHaveCount(0);
    await expect(rows(page).first()).toContainText('from 13 to 25 months');
    await other.getByRole('button', { name: 'Refresh now' }).click();
    await expect(other.getByRole('button', { name: 'Keep for 25 months…' })).toBeVisible();
    await expect(other.getByText(/are hidden/)).toHaveCount(0);
    await other.context().close();
  });

  test('the log is checked, and a hash that was noted is found after more was written', async ({
    page,
  }) => {
    await signIn(page, ADA, '/t/demo/admin/audit');
    const section = page.getByRole('region', { name: 'Is the log as it was written?' });
    const check = page.getByRole('button', { name: 'Check', exact: true });
    await check.click();
    await expect(
      section.getByText(/^Unbroken from .* It begins with the very first/),
    ).toBeVisible();
    const last = section.getByText(/^Last hash: [0-9a-f]{64}, of the entry of/);
    const noted = /[0-9a-f]{64}/.exec((await last.textContent()) ?? '')?.[0] ?? '';
    const made = await page.request.post(BOARDS_API, { data: { spec: spec('After the check') } });
    expect(made.status()).toBe(201);

    await section.getByRole('button', { name: 'Compare with a noted hash' }).click();
    const field = section.getByRole('textbox', { name: 'The hash that was noted' });
    await field.fill(noted);
    await field.press('Enter');
    await expect(section.getByText(/: all up to it is as it was then\.$/)).toBeVisible();
    await expect(last).not.toContainText(noted);
    await field.fill('0'.repeat(64));
    await field.press('Enter');
    await expect(section.getByText(/^No entry has the hash that you gave/)).toBeVisible();
  });
});

/**
 * `e2e:tokens` (#60 §8): a token is made, copied, used and revoked, and its text is nowhere once its dialog has closed. On the server with
 * sign-in on, where it opens the API until it is revoked; and on the stub, which every build of the pages can run.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { ADA, BEN, NEEDS_SIGN_IN, NO_SIGN_IN, signIn, SIGN_IN_BFF } from './signIn.ts';

const USERS = '/t/demo/admin/users';
const row = (page: Page, name: string) => page.locator(`tr[data-token="${name}"]`);
const account = (page: Page, name: string) => page.locator(`tr[data-account="${name}"]`);
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name });

async function choose(page: Page, name: string, item: string): Promise<void> {
  await page.getByRole('button', { name: `Actions for ${name}` }).click();
  await page.getByRole('menuitem', { name: item }).click();
}
async function axe(page: Page): Promise<void> {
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
  const r = await new AxeBuilder({ page })
    .exclude('[data-live-announcer]')
    .withTags(['wcag2a', 'wcag2aa', 'wcag22aa'])
    .analyze();
  expect(r.violations.map((v) => [v.id, v.nodes.map((n) => [n.target, n.html])])).toEqual([]);
}
/** Whether the page, its fields, its stores, its address or its history hold the text. A boolean, so that no report prints it. */
const holds = (page: Page, secret: string): Promise<boolean> =>
  page.evaluate(async (s) => {
    const caches = (await indexedDB.databases()).map((d) => d.name).join();
    const all = [
      document.documentElement.outerHTML,
      ...[...document.querySelectorAll('input, textarea')].map(
        (x) => (x as HTMLInputElement).value,
      ),
      JSON.stringify(Object.entries(localStorage)),
      JSON.stringify(Object.entries(sessionStorage)),
      JSON.stringify(history.state),
      location.href,
      document.cookie,
      caches,
      getSelection()?.toString() ?? '',
    ];
    return all.some((x) => x.includes(s));
  }, secret);
/** What the page says to its console, and asks the network for. */
function listen(page: Page): string[] {
  const heard: string[] = [];
  page.on('console', (m) => heard.push(m.text()));
  page.on('pageerror', (e) => heard.push(e.message));
  page.on('request', (r) => heard.push(`${r.url()} ${r.postData() ?? ''}`));
  return heard;
}
/** Fills in the open dialog of a new token, sends it and returns the text that shows. */
async function make(page: Page, name: string, password: string): Promise<string> {
  const form = dialog(page, 'New token');
  await expect(form.getByLabel('Name')).toBeFocused();
  await form.getByLabel('Name').fill(name);
  await form.getByLabel('Your own password').fill(password);
  await axe(page);
  await page.keyboard.press('Enter');
  const shown = page.getByLabel(`The token ${name}`);
  await expect(shown).toBeVisible();
  const secret = (await shown.textContent()) ?? '';
  expect(/^pulsus_(sa|pat)_[0-9A-Za-z]{49}$/.test(secret)).toBe(true);
  // Selected as it opens, whole and in one piece.
  await expect
    .poll(() => page.evaluate((s) => getSelection()?.toString() === s, secret))
    .toBe(true);
  await axe(page);
  return secret;
}

test.describe('e2e:tokens', () => {
  test.skip(NO_SIGN_IN, NEEDS_SIGN_IN);
  test.use({ baseURL: SIGN_IN_BFF });

  test('a service account’s: made, copied, used, revoked', async ({
    page,
    context,
    playwright,
  }) => {
    test.setTimeout(90_000);
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const name = `ci-${crypto.randomUUID().slice(0, 8)}`;
    await signIn(page, ADA, USERS);
    const heard = listen(page);
    await page.getByRole('radio', { name: 'Service accounts' }).click(); // a step that Back would take back
    await page.getByRole('button', { name: 'Add service account' }).click();
    const add = dialog(page, 'Add service account');
    await add.getByLabel('Name').fill(name);
    await add.getByText('Editor', { exact: true }).click();
    await axe(page);
    await add.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByText(`${name} was added. Now it needs a token.`)).toBeVisible();
    await expect(page.getByText('It has no tokens yet')).toBeVisible();
    await axe(page);

    // The name is taken now, whatever its case.
    await page.getByRole('button', { name: 'Add service account' }).click();
    await add.getByLabel('Name').fill(name.toUpperCase());
    await add.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(add.getByText('A service account has this name already.')).toBeVisible();
    await add.getByRole('button', { name: 'Show it' }).click();
    await expect(add).toHaveCount(0);

    await choose(page, name, 'New token…');
    const secret = await make(page, 'pipeline', ADA.password);
    const once = dialog(page, 'Copy the token now');
    const id = (await once.getByLabel('The id for X-Pulsus-User').textContent()) ?? '';
    await page.keyboard.press('Escape');
    await expect(once.getByText('You haven’t copied the token.')).toBeVisible();
    await axe(page);
    await page.goBack();
    await expect(once).toBeVisible();
    await once.getByRole('button', { name: 'Go back' }).click();
    await once.getByRole('button', { name: 'Copy token' }).click();
    await expect(once.getByText('Copied.')).toBeVisible();
    expect((await page.evaluate(() => navigator.clipboard.readText())) === secret).toBe(true);
    await once.getByRole('button', { name: 'Done' }).click();
    await expect(once).toHaveCount(0);
    await expect(page.getByRole('button', { name: `Actions for ${name}` })).toBeFocused();

    // Nowhere any more; the row has its last four characters.
    expect(await holds(page, secret)).toBe(false);
    expect(heard.some((x) => x.includes(secret))).toBe(false);
    await expect(row(page, 'pipeline')).toContainText(`pulsus_sa_…${secret.slice(-4)}`);
    await expect(row(page, 'pipeline')).toContainText('Never used');

    // A program with nothing but the token.
    const program = await playwright.request.newContext({
      baseURL: SIGN_IN_BFF,
      extraHTTPHeaders: { Authorization: `Bearer ${secret}`, 'X-Pulsus-User': id },
    });
    const who = async () => (await program.get('/api/dash/v1/bootstrap')).status();
    expect(await who()).toBe(200);
    await page.reload();
    await page.getByRole('button', { name, exact: true }).click();
    await expect(row(page, 'pipeline')).toContainText('from 127.0.0.1');

    await choose(page, 'pipeline', 'Revoke…');
    const revoke = dialog(page, 'Revoke token');
    await expect(revoke).toContainText('Last used');
    await axe(page);
    await revoke.getByRole('button', { name: 'Revoke', exact: true }).click();
    await expect(page.getByText('The token pipeline was revoked.')).toBeVisible();
    await expect(row(page, 'pipeline')).toContainText('Revoked');
    // Its menu stays, for the way to the audit log.
    await expect(page.getByRole('button', { name: 'Actions for pipeline' })).toBeFocused();
    await expect.poll(who).toBe(401);
    await program.dispose();

    await choose(page, name, 'Disable…');
    await dialog(page, 'Disable service account')
      .getByRole('button', { name: 'Disable', exact: true })
      .click();
    await expect(account(page, name)).toContainText('Disabled');
    expect(await holds(page, ADA.password)).toBe(false);
  });

  test('one’s own: closed without copying, and ended by an administrator', async ({
    page,
    browser,
    playwright,
  }) => {
    test.setTimeout(90_000);
    const name = `helper-${crypto.randomUUID().slice(0, 8)}`;
    await signIn(page, BEN, '/t/demo/boards');
    const open = async () => {
      await page.getByRole('button', { name: /user menu/ }).click();
      await page.getByRole('menuitem', { name: 'Access tokens…' }).click();
      await expect(page.getByText('With a token of your own')).toBeVisible();
    };
    await open();
    await axe(page);
    const mine = dialog(page, 'Access tokens');
    await mine.getByRole('button', { name: 'New token…' }).click();
    // He is an Editor: nothing above that is offered.
    await expect(page.getByRole('radio', { name: 'Editor' })).toBeVisible();
    await expect(page.getByRole('radio', { name: 'Admin' })).toHaveCount(0);
    const secret = await make(page, name, BEN.password);
    const once = dialog(page, 'Copy the token now');
    await once.getByRole('button', { name: 'Done' }).click();
    await once.getByRole('button', { name: 'Close without it' }).click();
    await expect(once).toHaveCount(0);
    await expect(mine.getByRole('button', { name: 'New token…' })).toBeFocused();
    await expect(mine.getByRole('list')).toContainText(name);
    expect(await holds(page, secret)).toBe(false);

    const program = await playwright.request.newContext({
      baseURL: SIGN_IN_BFF,
      extraHTTPHeaders: { Authorization: `Bearer ${secret}` },
    });
    const who = async () => (await program.get('/api/dash/v1/bootstrap')).status();
    expect(await who()).toBe(200);

    const hers = await (await browser.newContext({ baseURL: SIGN_IN_BFF })).newPage();
    await signIn(hers, ADA, `${USERS}?view=tokens`);
    await hers.getByRole('searchbox', { name: 'Search tokens' }).fill(name);
    await expect(hers.getByText('1 token', { exact: true })).toBeVisible();
    await expect(row(hers, name)).toContainText(BEN.name);
    await axe(hers);
    await choose(hers, name, 'Revoke…');
    await hers.getByRole('button', { name: 'Revoke', exact: true }).click();
    await expect(row(hers, name)).toContainText('Revoked');
    await expect.poll(who).toBe(401);
    await program.dispose();
    await hers.context().close();

    await page.keyboard.press('Escape');
    await expect(mine).toHaveCount(0);
    await expect(page.getByRole('button', { name: /user menu/ })).toBeFocused();
    await open();
    await expect(mine.getByRole('list')).toContainText('Revoked');
  });
});

test.describe('e2e:tokens, on the stub', () => {
  test('make, copy, leave without copying, revoke', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto(`${USERS}?view=accounts`);
    await choose(page, 'terraform', 'New token…');
    const password = 'correct horse battery';
    const secret = await make(page, 'staging', password);
    const once = dialog(page, 'Copy the token now');
    await once.getByRole('button', { name: 'Done' }).click();
    await expect(once.getByText('You haven’t copied the token.')).toBeVisible();
    await once.getByRole('button', { name: 'Go back' }).click();
    // By hand, from the selection that comes back with it.
    await page.keyboard.press('ControlOrMeta+c');
    await expect(once.getByText('Copied.')).toBeVisible();
    expect((await page.evaluate(() => navigator.clipboard.readText())) === secret).toBe(true);
    await page.keyboard.press('Escape');
    await expect(once).toHaveCount(0);
    expect(await holds(page, secret)).toBe(false);
    await choose(page, 'staging', 'Revoke…');
    await page.getByRole('button', { name: 'Revoke', exact: true }).click();
    await expect(row(page, 'staging')).toContainText('Revoked');
  });
});

test.describe('e2e:tokens, nothing gets lost beneath a dialog', () => {
  const password = 'correct horse battery';
  const guard = (page: Page) => dialog(page, 'Discard unsaved changes?');

  for (const over of ['New token', 'the token, copied', 'Revoke']) {
    test(`Back on a changed board asks, under ${over}`, async ({ page, context }) => {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await page.goto('/t/demo/boards');
      await page.getByRole('main').getByRole('link', { name: 'Service overview' }).first().click();
      await page.getByRole('button', { name: 'Edit board' }).click();
      await page.getByRole('button', { name: 'Add section' }).click();
      const url = page.url();
      await page.getByRole('button', { name: /user menu/ }).click();
      await page.getByRole('menuitem', { name: 'Access tokens…' }).click();
      await dialog(page, 'Access tokens').getByRole('button', { name: 'New token…' }).click();
      if (over !== 'New token') {
        await make(page, 'helper', password);
        await page.getByRole('button', { name: 'Copy token' }).click();
        await expect(page.getByText('Copied.')).toBeVisible();
      }
      if (over === 'Revoke') {
        await page.getByRole('button', { name: 'Done' }).last().click();
        await page.getByRole('button', { name: 'Revoke helper…' }).click();
        await expect(dialog(page, 'Revoke token')).toContainText('Person');
      }
      await page.goBack();
      await guard(page).getByRole('button', { name: 'Keep editing' }).click();
      await expect(guard(page)).toHaveCount(0);
      expect(page.url()).toBe(url);
      await page.goBack();
      await guard(page).getByRole('button', { name: 'Discard changes' }).click();
      await expect(page).toHaveURL((u) => u.pathname === '/t/demo/boards');
    });
  }

  test('a temporary password under Revoke stays, and the focus goes back to the row', async ({
    page,
  }) => {
    await page.goto(USERS);
    await page.getByRole('radio', { name: 'All tokens' }).click();
    await page.getByRole('radio', { name: 'People' }).click();
    await choose(page, 'Ben Falk', 'New temporary password…');
    await page.getByLabel('Your own password').fill(password);
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Revoke pipeline…' }).click();
    const revoke = dialog(page, 'Revoke token');
    await expect(revoke).toBeVisible();
    await page.goBack();
    await expect(revoke).toBeVisible();
    await revoke.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByLabel('Temporary password of Ben Falk')).toBeVisible();
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(page.getByRole('button', { name: 'Actions for Ben Falk' })).toBeFocused();
  });

  test('the id copied after the token: the clipboard has the id, and the dialog says so', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto(`${USERS}?view=accounts`);
    await choose(page, 'terraform', 'New token…');
    const secret = await make(page, 'staging', password);
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
    await page.getByRole('button', { name: 'Copy token' }).click();
    await expect(page.getByText('Copied.')).toBeVisible();
    await page.getByRole('button', { name: 'Copy the id', exact: true }).click();
    await expect(page.getByText('The id is in the clipboard now, not the token.')).toBeVisible();
    expect(await clipboard()).toBe('s-terraform');
    await page.keyboard.press('Escape');
    await expect(page.getByText('The clipboard has something else now.')).toBeVisible();
    await axe(page);
    await page.getByRole('button', { name: 'Go back' }).click();
    await page.getByRole('button', { name: 'Copy token' }).click();
    await expect(page.getByText('Copied.')).toBeVisible();
    expect((await clipboard()) === secret).toBe(true);
    await page.keyboard.press('Escape');
    await expect(dialog(page, 'Copy the token now')).toHaveCount(0);
  });
});

test.describe('e2e:tokens, sign-in off', () => {
  test.use({ baseURL: 'http://localhost:4174' });

  test('the views point to the commands, and the menu has no tokens', async ({ page }) => {
    for (const view of ['accounts', 'tokens']) {
      await page.goto(`${USERS}?view=${view}`);
      await expect(page.getByText('Sign-in is off')).toBeVisible();
      await expect(page.getByText('pulsus-dash tokens add')).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await axe(page);
    }
    await page.getByRole('button', { name: /user menu/ }).click();
    await expect(page.getByRole('menuitem', { name: /About/ })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Access tokens…' })).toHaveCount(0);
  });
});

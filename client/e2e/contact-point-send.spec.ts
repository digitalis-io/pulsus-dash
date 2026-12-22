/**
 * `e2e:contact-point-send` (#763 §5.3; ALR-061, ALR-062, ALR-063): a contact point made in the app
 * really sends, through the http-mode BFF's delivery worker to the fake's hooks. The first one a
 * user makes is the default; an untouched secret still works after a save; a replaced one is used;
 * one a policy names cannot be deleted. Chromium only (`chromiumOnly`).
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import {
  clearDefault,
  createPoint,
  getPoint,
  hookPath,
  hookUrl,
  POLICY_API,
  randomId,
  removePoint,
  testPosts,
} from './contactPointApi.ts';

const ROOM = '/t/demo/alerts/contact-points';
const slack = (page: Page) => page.getByRole('group', { name: /^Slack/ });
const uidOf = (page: Page): string => new URL(page.url()).pathname.split('/').at(-1) ?? '';

test.describe('e2e:contact-point-send (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });
  test.describe.configure({ mode: 'serial' });

  let made: string | null = null;
  test.afterEach(async ({ request }) => {
    if (made !== null) await removePoint(request, made);
    made = null;
  });

  test('the first Slack point is the default and sends', async ({ page, request }) => {
    await clearDefault(request);
    const id = randomId();
    const url = hookUrl(200, id);
    const answers: string[] = [];
    page.on('response', (r) => {
      if (!r.url().includes('/contact-points')) return;
      void r
        .text()
        .then((t) => answers.push(t))
        .catch(() => undefined);
    });
    await page.goto(ROOM);
    // The empty state's link, or the toolbar's when another spec has a contact point.
    await page.getByRole('link', { name: 'Add contact point' }).last().click();
    await page.getByRole('textbox', { name: 'Name' }).fill(`First ${id}`);
    await page.getByRole('button', { name: /^Slack/ }).click();
    await expect(page.getByRole('checkbox', { name: /^Default/ })).toBeChecked();
    await slack(page).getByLabel('Webhook URL', { exact: true }).fill(url);
    await slack(page).getByRole('button', { name: 'Save and send test' }).click();
    await expect(page.getByText(/^Sent\. Slack answered 200 in \d+ ms/)).toBeVisible({
      timeout: 20_000,
    });
    made = uidOf(page);
    expect((await getPoint(request, made)).isDefault).toBe(true);
    expect(await testPosts(request, hookPath(200, id))).toBe(1);
    expect(answers.length).toBeGreaterThan(1);
    expect(answers.join('\n')).not.toContain(url);
    // A reload repeats no test.
    await page.reload();
    await expect(page.getByRole('textbox', { name: 'Name' })).toHaveValue(`First ${id}`);
    await expect(slack(page).getByText(/^Saved/)).toBeVisible();
    expect(await testPosts(request, hookPath(200, id))).toBe(1);
  });

  test('an untouched secret is kept, a replaced one is used', async ({ page, request }) => {
    const id = randomId();
    made = (
      await createPoint(request, {
        name: `Keep ${id}`,
        integrations: [
          { uid: 's1', kind: 'slack', settings: { url: { value: hookUrl(200, id) } } },
        ],
      })
    ).uid;
    await page.goto(`${ROOM}/${made}`);
    // Saving from the keyboard keeps the place: typing goes on where it was (review r1 #4).
    const name = page.getByRole('textbox', { name: 'Name' });
    await name.fill(`Renamed ${id}`);
    await page.keyboard.press('Control+s');
    await expect(page.getByText('v2', { exact: true })).toBeVisible();
    await expect(name).toBeFocused();
    const retries = page.getByRole('textbox', { name: 'Retries' });
    await retries.fill('4');
    await page.keyboard.press('Control+s');
    await expect(page.getByText('v3', { exact: true })).toBeVisible();
    await expect(retries).toBeFocused();
    await retries.fill('5');
    await slack(page).getByRole('button', { name: 'Save and send test' }).click();
    await expect(page.getByText(/^Sent\. Slack answered 200/)).toBeVisible({ timeout: 20_000 });
    expect(await testPosts(request, hookPath(200, id))).toBe(1);
    expect((await getPoint(request, made)).name).toBe(`Renamed ${id}`);

    await slack(page).getByRole('button', { name: 'Replace Webhook URL' }).click();
    await slack(page).getByLabel('Webhook URL', { exact: true }).fill(hookUrl(403, id));
    await slack(page).getByRole('button', { name: 'Save and send test' }).click();
    await expect(page.getByText('Slack refused the credential (403).')).toBeVisible({
      timeout: 20_000,
    });
    expect(await testPosts(request, hookPath(403, id))).toBe(1);
  });

  test('a blocked address says so and who can allow it', async ({ page, request }) => {
    const id = randomId();
    // serve.sh lists this host but excepts the loopback only: refused by its address, never dialled.
    const url = `http://10.77.66.55:8443/hook/${id}`;
    made = (
      await createPoint(request, {
        name: `Blocked ${id}`,
        integrations: [{ uid: 's1', kind: 'slack', settings: { url: { value: url } } }],
      })
    ).uid;
    await page.goto(`${ROOM}/${made}`);
    const answer = page.waitForResponse((r) => r.url().endsWith('/integrations/s1/test'));
    await slack(page).getByRole('button', { name: 'Send test' }).click();
    const raw = await (await answer).text();
    expect(JSON.parse(raw)).toMatchObject({ class: 'internal', reason: 'egress_address' });
    expect(raw).not.toContain('10.77.66.55');
    await expect(
      page.getByText(
        'This server blocks this address. An operator may be able to allow it with egress.exceptions.',
      ),
    ).toBeVisible({ timeout: 20_000 });
  });

  test('one a policy names cannot be deleted', async ({ page, request }) => {
    const id = randomId();
    // It stays: the server keeps what any policy version since the routed one names. The dispatcher
    // moves the routed version on its passes, but only on the leader and only with delivery on, and
    // here the 4173 server, whose delivery is off, may lead. It has no role, so nothing uses it.
    const { uid } = await createPoint(request, {
      name: `Routed ${id}`,
      integrations: [{ uid: 's1', kind: 'slack', settings: { url: { value: hookUrl(200, id) } } }],
    });
    interface Policy {
      policy: Record<string, unknown> & { routes?: unknown[] };
      etag: string;
    }
    const read = async (): Promise<Policy> =>
      (await (await request.get(POLICY_API)).json()) as Policy;
    const write = async (policy: Policy['policy'], etag: string): Promise<void> => {
      const r = await request.put(POLICY_API, {
        headers: { 'If-Match': `"${etag}"` },
        data: policy,
      });
      expect(r.status(), await r.text()).toBe(200);
    };
    const before = await read();
    const route = {
      name: `e2e-${id}`,
      matchers: [{ name: 'e2e', op: '=', value: id }],
      receiver: uid,
    };
    await write(
      { ...before.policy, routes: [...(before.policy.routes ?? []), route] },
      before.etag,
    );
    try {
      await page.goto(`${ROOM}/${uid}`);
      await page.getByRole('button', { name: 'Delete' }).click();
      const dialog = page.getByRole('dialog', { name: `Delete Routed ${id}?` });
      await expect(dialog.getByText(`e2e-${id}`)).toBeVisible();
      await expect(dialog.getByText(/Point these routes elsewhere first/)).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Delete contact point' })).toHaveCount(0);
    } finally {
      await write(before.policy, (await read()).etag);
    }
  });
});

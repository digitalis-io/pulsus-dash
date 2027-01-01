/**
 * `e2e:routing` (#764 §5.3; ALR-071, ALR-072, ALR-074): the Routing page against the http-mode BFF,
 * with delivery on. A route made in the app says which rule moves, and that rule's next real alert
 * goes where it leads; the rule editor says so; a concurrent save is never overwritten; nothing the
 * user did not touch changes. This file alone writes the notification policy: each case uses its own
 * random `team`, asserts nothing about the root and puts the policy back. Chromium only.
 */
import { readFileSync } from 'node:fs';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { deleteRules, RULES_API, type WireRule } from './alertAuthoring.ts';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import {
  CP_API,
  createPoint,
  getPoint,
  hookPath,
  hookUrl,
  POLICY_API,
  posts,
  randomId,
  removePoint,
} from './contactPointApi.ts';

const ROOM = '/t/demo/alerts/routing';

type Json = Record<string, unknown>;
interface Policy {
  policy: Json & { routes?: Json[] };
  version: number;
  routedVersion: number;
  etag: string;
}

const readPolicy = async (request: APIRequestContext): Promise<Policy> =>
  (await (await request.get(POLICY_API)).json()) as Policy;

/** Changes the stored policy as another session would. */
async function edit(
  request: APIRequestContext,
  change: (p: Policy['policy']) => Policy['policy'],
): Promise<void> {
  const { policy, etag } = await readPolicy(request);
  const r = await request.put(POLICY_API, {
    headers: { 'If-Match': `"${etag}"` },
    data: change(policy),
  });
  expect(r.status(), await r.text()).toBe(200);
}

const byTeam = (team: string, over: Json = {}): Json => ({
  matchers: [{ name: 'team', op: '=', value: team }],
  groupBy: ['pulsus_rule_uid'],
  ...over,
});
const appended = (route: Json) => (p: Policy['policy']) => ({
  ...p,
  routes: [...(p.routes ?? []), route],
});

const hook = (id: string, status = 200): Json => ({
  uid: 's1',
  kind: 'slack',
  settings: { url: { value: hookUrl(status, id) } },
});
const row = (page: Page, team: string) =>
  page.locator('[data-route]').filter({ hasText: `team is ${team}` });
const panel = (page: Page) => page.locator('[data-panel]');

test.describe('e2e:routing (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 1000 } });
  test.describe.configure({ mode: 'serial' });

  let before: Policy['policy'];
  let rules: string[] = [];
  let points: string[] = [];
  test.beforeEach(async ({ request }) => {
    before = (await readPolicy(request)).policy;
  });
  test.afterEach(async ({ request }) => {
    test.setTimeout(120_000);
    await deleteRules(request, rules);
    await edit(request, () => before);
    // A point goes once no version since the routed one names it; an open group may keep it.
    for (const uid of points) {
      await expect
        .poll(
          async () => {
            await removePoint(request, uid);
            return (await request.get(`${CP_API}/${uid}`)).status();
          },
          { timeout: 60_000, intervals: [1000] },
        )
        .toBe(404)
        .catch(() => undefined);
    }
    rules = [];
    points = [];
  });

  const point = async (request: APIRequestContext, name: string, id: string): Promise<string> => {
    const { uid } = await createPoint(request, { name, integrations: [hook(id)] });
    points.push(uid);
    return uid;
  };
  const rule = async (request: APIRequestContext, team: string): Promise<WireRule> => {
    const r = await request.post(`${RULES_API}?paused=true`, {
      data: {
        spec: {
          title: `Routed ${team}`,
          ownerTeam: 'e2e',
          kind: 'threshold',
          queries: [{ ref: 'A', lang: 'promql', text: 'burn_requests_rate' }],
          condition: { type: 'threshold', ref: 'A', op: 'above', value: 0 },
          interval: '30s',
          for: '0',
          severity: 'SEV3',
          noData: 'alert',
          labels: { team },
        },
      },
    });
    expect(r.status(), await r.text()).toBe(201);
    const made = (await r.json()) as WireRule;
    rules.push(made.uid);
    return made;
  };

  test('a real alert follows a route made here, and the rule editor says so', async ({
    page,
    request,
  }) => {
    test.setTimeout(300_000);
    const team = `t${randomId()}`;
    const uid = await point(request, `Oncall ${team}`, team);
    const made = await rule(request, team);

    await page.goto(ROOM);
    await page.getByRole('button', { name: 'Add route' }).click();
    const form = panel(page);
    await form.getByRole('combobox', { name: 'Label 1' }).fill('team');
    await form.getByRole('combobox', { name: 'Value 1' }).fill(team);
    await form.getByRole('textbox', { name: 'First message after' }).fill('1s');
    await form.getByRole('button', { name: /Send to/ }).click();
    await page.getByRole('option', { name: `Oncall ${team}`, exact: true }).click();
    await form.getByRole('button', { name: /One message per/ }).click();
    await page.getByRole('option', { name: 'rule', exact: true }).click();
    // Before saving: the rule is listed, moving there.
    const impact = form.locator('[data-impact]');
    await expect(impact.getByText('1 rule will move')).toBeVisible({ timeout: 15_000 });
    await expect(impact.getByText(`Routed ${team}`)).toBeVisible();
    // This test's own rule: another spec's rule may be listed too.
    await expect(impact.getByRole('listitem').filter({ hasText: `Routed ${team}` })).toContainText(
      `→ Oncall ${team}`,
    );
    await form.getByRole('button', { name: 'Save route' }).click();
    await expect(page.getByText(/^Saved as v\d+$/)).toBeVisible();
    await expect(row(page, team)).toContainText('1 rule');
    await expect(page.locator('[data-in-use="true"]')).toHaveText('In use', { timeout: 60_000 });

    const resumed = await request.post(`${RULES_API}/${made.uid}/resume`, {
      headers: { 'If-Match': `"${made.etag}"` },
    });
    expect(resumed.status(), await resumed.text()).toBe(200);
    await expect
      .poll(async () => (await posts(request, hookPath(200, team))).filter((x) => !x.test).length, {
        timeout: 150_000,
        intervals: [2000],
      })
      .toBeGreaterThan(0);
    await expect
      .poll(
        async () => {
          const r = await request.get(`${RULES_API}/${made.uid}/notifications`);
          const { items } = (await r.json()) as { items: { contactPoint: { uid: string } }[] };
          return [...new Set(items.map((x) => x.contactPoint.uid))];
        },
        { timeout: 30_000 },
      )
      .toEqual([uid]);

    // The rule editor names it, by the route, which its link shows with the rule in Try it.
    await page.goto(`/t/demo/alerts/rules/${made.uid}`);
    const card = page.locator('[data-rule-card]').filter({ hasText: 'Send notifications' });
    await expect(card.getByText(`→ Oncall ${team}`)).toBeVisible({ timeout: 15_000 });
    await card.getByRole('link', { name: /^by route \d+$/ }).click();
    await expect(row(page, team).getByRole('button').first()).toBeFocused();
    const tryIt = page.locator('[data-try]');
    await expect(tryIt.getByRole('combobox', { name: 'Rule' })).toHaveValue(`Routed ${team}`);
    await expect(tryIt.getByText(`Oncall ${team}`)).toBeVisible();
    await expect(row(page, team)).toHaveAttribute('data-lit', 'true');

    // Nothing left to send with: the editor and the route say so.
    const p = await getPoint(request, uid);
    const off = await request.put(`${CP_API}/${uid}`, {
      headers: { 'If-Match': `"${p.etag}"` },
      data: {
        name: p.name,
        isDefault: false,
        integrations: p.integrations.map((i) => ({
          uid: i.uid,
          kind: i.kind,
          disabled: true,
          settings: { url: { keep: true } },
        })),
      },
    });
    expect(off.status(), await off.text()).toBe(200);
    await page.goto(`/t/demo/alerts/rules/${made.uid}`);
    await expect(
      card.getByText(`These alerts reach nobody: Oncall ${team} has no enabled integration.`),
    ).toBeVisible({ timeout: 15_000 });
    await page.goto(ROOM);
    await expect(row(page, team).locator('[data-nobody="no_integration"]')).toBeVisible();
  });

  // `e2e:alert-event` (#792 §4.2, §4.6, §4.7), here as this file alone writes the policy: a delivered alert has
  // its page, to which the list, the message that was sent and the link that Share copies lead.
  test('e2e:alert-event: a delivered alert has its page, from the list, its message and a shared link', async ({
    page,
    request,
    browser,
    context,
  }) => {
    test.setTimeout(300_000);
    const team = `t${randomId()}`;
    const receiver = await point(request, `Oncall ${team}`, team);
    const made = await rule(request, team);
    await edit(request, appended(byTeam(team, { receiver, groupWait: '1s' })));
    const resumed = await request.post(`${RULES_API}/${made.uid}/resume`, {
      headers: { 'If-Match': `"${made.etag}"` },
    });
    expect(resumed.status(), await resumed.text()).toBe(200);

    await page.goto(`/t/demo/alerts/history?q=${team}`);
    const event = page.locator('[data-event]').first();
    // The stand-in data source answers the evaluator with an error or a value: people are told of both.
    await expect(event.locator('[data-state]')).toContainText(/Firing|Error/, { timeout: 150_000 });
    await event.getByRole('link').click();
    await expect(page).toHaveURL(/\/alerts\/history\/[^/]+\/[0-9a-f]{32}\/\d+\?from=20.*&to=now/);
    let head = page.getByRole('region', { name: `Routed ${team}` });
    // What can be done with it, and whether it was acknowledged, in the row over the page.
    const actions = page.getByRole('group', { name: 'Actions for the alert' });
    await expect(head.locator('[data-state]')).toHaveText(/^(●Firing|✖Error)$/);
    await expect(head).toContainText('SEV3');
    await expect(head).toContainText('Alerts when > 0');

    // Whom it was told to, read again by itself until it was.
    const told = page.getByRole('region', { name: 'Notifications' });
    await expect(told.getByRole('listitem').first()).toContainText(`Oncall ${team}`, {
      timeout: 150_000,
    });
    await expect(told.getByRole('listitem').first()).toContainText('Delivered', {
      timeout: 60_000,
    });
    // Its chart, with its line and its time.
    const chart = page.getByRole('region', { name: 'Chart' });
    await expect(chart.locator('[data-alert-layer]')).toBeVisible({ timeout: 30_000 });
    await expect(chart.getByText('⚠ SEV3 > 0')).toBeVisible();

    await actions.getByRole('button', { name: 'Acknowledge' }).click();
    await expect(actions).toContainText(/Acknowledged \d\d:\d\d/);
    await expect(page.getByRole('region', { name: 'What happened' })).toContainText('Acknowledged');
    const path = new URL(page.url()).pathname;
    // The message as it was sent, rendered from its stored payload: its link, and a push's of the same alert.
    // Either of the rig's two servers may have sent it, each with its own port.
    const [, instance = '', began = ''] = /\/([0-9a-f]{32})\/(\d+)$/.exec(path) ?? [];
    const { items } = (await (
      await request.get(
        `${RULES_API}/${made.uid}/notifications?instance=${instance}&event=${began}`,
      )
    ).json()) as { items: { job: string; outcome: string }[] };
    const sent = await request.post('/api/dash/v1/alerting/preview', {
      data: {
        rule: { uid: made.uid },
        firing: { job: items.find((m) => m.outcome === 'delivered')?.job },
      },
    });
    expect(sent.status(), await sent.text()).toBe(200);
    const text = (await sent.text()).replaceAll(/\\+u0026/g, '&').replaceAll('&amp;', '&');
    const full = new URL(/http:\/\/localhost:\d+(\/alerting\/rules\/[^\s"|>\\]*fp=[^\s"|>\\]*)/.exec(text)?.[1] ?? '', HTTP_BFF); // prettier-ignore
    const minute = (ms: number): string => Math.floor(ms / 60_000).toString(36);
    const from = Number(full.searchParams.get('from'));
    expect(from).toBe(Number(began) - 3_600_000);
    const push = `/a/${made.uid}/${full.searchParams.get('fp') ?? ''}/${minute(from)}.${minute(Date.now() + 900_000)}`;
    const opens = async (link: string, title: string): Promise<void> => {
      await page.goto(link);
      await expect(page.getByRole('region', { name: title })).toBeVisible();
      expect(new URL(page.url()).pathname).toBe(path);
    };
    await opens(full.pathname + full.search, `Routed ${team}`);
    await opens(push, `Routed ${team}`);

    // Shared: the same link from the page and from the row, for a colleague after the rule was renamed.
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const copied = () => page.evaluate(() => navigator.clipboard.readText());
    await actions.getByRole('button', { name: 'Share', exact: true }).click();
    await expect.poll(copied).toBe(new URL(path, HTTP_BFF).href);
    await page.goto(`/t/demo/alerts/history?q=${team}`);
    await page.evaluate(() => navigator.clipboard.writeText('-'));
    await event.getByRole('button', { name: `Share Routed ${team}` }).click();
    await expect.poll(copied).toBe(new URL(path, HTTP_BFF).href);
    const now = (await (await request.get(`${RULES_API}/${made.uid}`)).json()) as WireRule & {
      spec: Json;
    };
    const renamed = await request.put(`${RULES_API}/${made.uid}`, {
      headers: { 'If-Match': `"${now.etag}"` },
      data: { spec: { ...now.spec, title: `Renamed ${team}` } },
    });
    expect(renamed.status(), await renamed.text()).toBe(200);
    const colleague = await browser.newContext();
    const theirs = await colleague.newPage();
    await theirs.goto(await copied());
    await expect(theirs.getByRole('region', { name: `Renamed ${team}` })).toBeVisible();
    expect(new URL(theirs.url()).pathname).toBe(path);
    expect(new URL(theirs.url()).searchParams.get('from')).toMatch(/^20\d\d-/);
    await colleague.close();
    head = page.getByRole('region', { name: `Renamed ${team}` });

    // The same for whoever opens its address.
    await page.goto(path);
    await expect(actions).toContainText(/Acknowledged \d\d:\d\d/);
    await actions.getByRole('button', { name: 'Undo' }).click();
    await expect(actions).toContainText('Not acknowledged');

    // The end of it, by itself; its page stays.
    const at = page.url();
    const { etag } = (await (await request.get(`${RULES_API}/${made.uid}`)).json()) as WireRule;
    await request.delete(`${RULES_API}/${made.uid}`, { headers: { 'If-Match': `"${etag}"` } });
    await expect(head).toContainText('Rule deleted', { timeout: 15_000 });
    await expect(actions.getByRole('button', { name: 'Acknowledge' })).toHaveCount(0);
    await page.goto(at);
    await expect(head).toContainText('Deleted rule');
    // The server doesn't redirect the push of a deleted rule: the app opens its alert all the same.
    for (const link of [push, full.pathname + full.search]) {
      await opens(link, `Renamed ${team}`);
      await expect(head).toContainText('Deleted rule');
    }
    const other = at.replace(/\/\d+\?/, '/1000000000000?');
    await page.goto(other);
    await expect(
      page.getByText(/^(This alert doesn’t exist|Older than the history)/),
    ).toBeVisible();
  });

  test('a concurrent change is reported, never overwritten', async ({ page, request }) => {
    const [mine, theirs] = [`t${randomId()}`, `t${randomId()}`];
    await page.goto(ROOM);
    await page.getByRole('button', { name: 'Add route' }).click();
    const form = panel(page);
    await form.getByRole('combobox', { name: 'Label 1' }).fill('team');
    await form.getByRole('combobox', { name: 'Value 1' }).fill(mine);
    await expect(form.locator('[data-impact]')).toContainText(
      'No existing rule changes where its alerts go.',
    );
    await edit(request, appended(byTeam(theirs)));
    await form.getByRole('button', { name: 'Save route' }).click();
    await expect(page.getByText(/Your change is now on top of it, not saved yet/)).toBeVisible();
    const teams = async (): Promise<string[]> =>
      ((await readPolicy(request)).policy.routes ?? []).flatMap((r) =>
        (r['matchers'] as { value: string }[]).map((m) => m.value),
      );
    expect(await teams()).toContain(theirs);
    expect(await teams()).not.toContain(mine);
    await form.getByRole('button', { name: 'Save route' }).click();
    await expect(page.getByText(/^Saved as v\d+$/)).toBeVisible();
    expect(await teams()).toEqual(expect.arrayContaining([mine, theirs]));
  });

  test('a contact point changed in another tab is read again on return; what was typed stays', async ({
    page,
    context,
    request,
  }) => {
    const team = `t${randomId()}`;
    const uid = await point(request, `Oncall ${team}`, team);
    await edit(request, appended(byTeam(team, { receiver: uid })));
    await page.goto(ROOM);
    await expect(row(page, team)).toContainText(`→Oncall ${team}`);
    await page.getByRole('button', { name: 'Add route' }).click();
    const form = panel(page);
    await form.getByRole('combobox', { name: 'Label 1' }).fill('team');
    const value = form.getByRole('combobox', { name: 'Value 1' });
    await value.pressSequentially('hal');

    const other = await context.newPage();
    await other.goto(`/t/demo/alerts/contact-points/${uid}`);
    await other.getByRole('textbox', { name: 'Name' }).fill(`Night ${team}`);
    await other.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(async () => (await getPoint(request, uid)).name).toBe(`Night ${team}`);
    await expect(row(page, team)).toContainText(`→Oncall ${team}`);
    await other.close();

    await page.bringToFront();
    // A headless browser never hides a page, so it is told what a real one says on return.
    await page.evaluate(() => {
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    });
    await expect(row(page, team)).toContainText(`→Night ${team}`);
    await expect(value).toBeFocused();
    await page.keyboard.type('f');
    await expect(value).toHaveValue('half');
    // Neither saved nor put aside.
    await expect(form.getByRole('button', { name: 'Save route' })).toBeEnabled();
    expect(((await readPolicy(request)).policy.routes ?? []).length).toBe(
      (before.routes ?? []).length + 1,
    );
  });

  test('nothing the user did not touch changes', async ({ page, request }) => {
    const team = `t${randomId()}`;
    await edit(request, (p) => ({
      ...appended(
        byTeam(team, {
          name: `Old ${team}`,
          groupBy: ['@incident'],
          ownerOfOrigin: true,
          continue: true,
          repeatInterval: '1d',
          routes: [
            byTeam('x', {
              groupBy: [],
              ownerOfOrigin: false,
              routes: [byTeam('y', { groupWait: '1m' })],
            }),
          ],
        }),
      )(p),
      inhibitRules: [
        {
          name: `quiet ${team}`,
          sourceMatchers: [{ name: 'severity', op: '=', value: 'SEV1' }],
          targetMatchers: [{ name: 'severity', op: '=~', value: 'SEV[34]' }],
          equal: ['team'],
        },
      ],
    }));
    const was = JSON.stringify((await readPolicy(request)).policy);
    await page.goto(ROOM);
    await expect(page.getByText(`quiet ${team}`)).toBeVisible();
    const routes = page.locator('[data-route]').filter({ hasText: `Old ${team}` });
    await routes.getByRole('button').first().click();
    await panel(page).getByRole('textbox', { name: 'Name (optional)' }).fill(`New ${team}`);
    await panel(page).getByRole('button', { name: 'Save route' }).click();
    await expect(page.getByText(/^Saved as v\d+$/)).toBeVisible();
    const now = JSON.stringify((await readPolicy(request)).policy);
    expect(now).toBe(was.replace(`Old ${team}`, `New ${team}`));
  });

  test('a policy exported, edited and imported shows what moves before it is saved', async ({
    page,
    request,
  }) => {
    const [was, team] = [`t${randomId()}`, `t${randomId()}`];
    const uid = await point(request, `Oncall ${team}`, team);
    await rule(request, team);
    await edit(request, appended(byTeam(was, { receiver: uid })));
    await page.goto(ROOM);
    await expect(row(page, was)).toBeVisible();
    const saved = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export' }).click();
    const file = await saved;
    expect(file.suggestedFilename()).toBe('routing.yaml');
    const yaml = readFileSync(await file.path(), 'utf8');
    expect(yaml).toContain(was);

    const { version } = await readPolicy(request);
    await page.locator('input[type="file"]').setInputFiles({
      name: 'edited.yaml',
      mimeType: 'application/yaml',
      buffer: Buffer.from(yaml.replaceAll(was, team)),
    });
    const form = panel(page);
    await expect(form.getByText('Routes: 1 added, 1 removed, 0 changed')).toBeVisible();
    const impact = form.locator('[data-impact]');
    await expect(impact.getByText(`Routed ${team}`)).toBeVisible({ timeout: 15_000 });
    // This test's own rule: another spec's rule may be listed too.
    await expect(impact.getByRole('listitem').filter({ hasText: `Routed ${team}` })).toContainText(
      `→ Oncall ${team}`,
    );
    expect((await readPolicy(request)).version).toBe(version);
    await form.getByRole('button', { name: 'Replace routing' }).click();
    await expect(page.getByText(/^Saved as v\d+$/)).toBeVisible();
    await expect(row(page, team)).toContainText('1 rule');
    const now = JSON.stringify((await readPolicy(request)).policy);
    expect(now).toContain(team);
    expect(now).not.toContain(was);
  });

  test('a contact point a policy names cannot be deleted', async ({ page, request }) => {
    const id = randomId();
    const uid = await point(request, `Named ${id}`, id);
    await edit(request, appended(byTeam(`t${id}`, { name: `e2e-${id}`, receiver: uid })));
    await page.goto(`/t/demo/alerts/contact-points/${uid}`);
    await page.getByRole('button', { name: 'Delete' }).click();
    const dialog = page.getByRole('dialog', { name: `Delete Named ${id}?` });
    await expect(dialog.getByText(`e2e-${id}`)).toBeVisible();
    await expect(dialog.getByText(/Point these routes elsewhere first/)).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Delete contact point' })).toHaveCount(0);
  });
});

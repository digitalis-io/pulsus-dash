/**
 * `e2e:silence` (ALR-077, ALR-078; ADR-0098): from a real alert to an active silence, longer, and its end; and a planned one that
 * repeats. Against the http-mode BFF and its database. Then the pages at each width, on the stub. Chromium only.
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { deleteRules, RULES_API, type WireRule } from './alertAuthoring.ts';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { randomId } from './contactPointApi.ts';
import { animationsDone, open } from './helpers.ts';
import { seedSilences } from './silenceSeeds.ts';

const API = '/api/dash/v1/alerting';
interface Wire {
  uid: string;
  reason: string;
  state: string;
  scope: object;
  window?: { start: number; end: number };
}
const silences = async (request: APIRequestContext, reason: string): Promise<Wire[]> => {
  const r = await request.get(`${API}/silences?state=active,planned,ended&limit=200`);
  expect(r.status(), await r.text()).toBe(200);
  return ((await r.json()) as { items: Wire[] }).items.filter((s) => s.reason.includes(reason));
};

test.describe('e2e:silence (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });
  let rules: string[] = [];
  const team = `t${randomId()}`;
  test.afterEach(async ({ request }) => {
    for (const s of await silences(request, team)) {
      await request.post(`${API}/silences/${s.uid}/end`, { data: { which: 'all' } });
    }
    await deleteRules(request, rules);
    rules = [];
  });

  test('from an alert to a silence, and its end; then one for every week', async ({
    page,
    request,
  }) => {
    test.setTimeout(240_000);
    const made = await request.post(RULES_API, {
      data: {
        spec: {
          title: `Silence ${team}`,
          ownerTeam: 'e2e',
          kind: 'threshold',
          queries: [{ ref: 'A', lang: 'promql', text: 'burn_requests_rate' }],
          condition: { type: 'threshold', ref: 'A', op: 'above', value: 0 },
          interval: '30s',
          for: '0',
          severity: 'SEV2',
          noData: 'alert',
          labels: { team },
        },
      },
    });
    expect(made.status(), await made.text()).toBe(201);
    const { uid } = (await made.json()) as WireRule;
    rules.push(uid);
    await expect
      .poll(
        async () => {
          const r = await request.get(`${API}/instances?rule=${uid}&state=firing,nodata,error`);
          return ((await r.json()) as { items: unknown[] }).items.length;
        },
        { timeout: 120_000, intervals: [500] },
      )
      .toBeGreaterThan(0);

    await page.goto(`/t/demo/alerts/history?q=${team}`);
    const row = page.locator('[data-event]').first();
    await row.getByRole('button', { name: `Silence Silence ${team}` }).click();
    const form = page.getByRole('dialog', { name: `Silence: Silence ${team}` });
    await expect(form.locator('[data-muted-count]')).toHaveText('1');
    await form.getByRole('textbox', { name: 'Reason' }).fill(`Swap ${team}`);
    await form.getByRole('button', { name: /^Silence until/ }).click();
    await expect(page.getByText(/^1 alert silenced until \d\d:\d\d/)).toBeVisible();
    const [one] = await silences(request, `Swap ${team}`);
    expect(one).toMatchObject({ state: 'active', scope: { alerts: [{ rule: uid }] } });

    // The mark leads to the list; there it lasts an hour more, and is ended.
    await page.locator('[data-silence-mark] a').click();
    const card = page.locator(`[data-silence="${one?.uid ?? ''}"]`);
    await expect(card).toContainText('1 alert muted');
    await card.getByRole('button', { name: /^\+1 hour/ }).click();
    await expect(page.getByText(/^Silenced until/)).toBeVisible();
    await expect
      .poll(async () => (await silences(request, `Swap ${team}`))[0]?.window?.end)
      .toBe((one?.window?.end ?? 0) + 3_600_000);
    await card.getByRole('button', { name: /^End now/ }).click();
    await expect(page.getByText(/^Ended\. The alert it muted is told now/)).toBeVisible();
    await expect(page.getByRole('region', { name: 'Ended' })).toContainText(`Swap ${team}`);

    // From nothing: by its label, with the block dragged to another day.
    await page.getByRole('link', { name: 'New silence' }).click();
    await page.getByRole('searchbox', { name: /^Search rules/ }).fill(team);
    await page.getByRole('region', { name: 'team' }).getByText(team, { exact: true }).click();
    await expect(page.locator('[data-muted-count]')).not.toHaveText('0');
    await page.getByRole('radio', { name: 'Weekly' }).click();
    const block = page.getByRole('slider');
    const before = await block.getAttribute('aria-valuetext');
    const box = await block.boundingBox();
    if (box === null) throw new Error('no block');
    // Its top: late in the evening the block is a thin one, with the grip of its end below.
    await page.mouse.move(box.x + 20, box.y + 1);
    await page.mouse.down();
    await page.mouse.move(box.x + 20 + 2.2 * box.width, box.y + 1, { steps: 8 });
    await page.mouse.up();
    await expect(block).not.toHaveAttribute('aria-valuetext', before ?? '');
    await page.getByRole('textbox', { name: 'Reason' }).fill(`Weekly ${team}`);
    await page.getByRole('button', { name: /^Silence every/ }).click();
    await expect(page).toHaveURL(/\/alerts\/silences\?/);
    await expect(page.getByRole('region', { name: 'Repeating' })).toContainText(`Weekly ${team}`);
    const [week] = await silences(request, `Weekly ${team}`);
    expect(week).toMatchObject({
      state: 'planned',
      scope: { conditions: [{ label: 'team', op: 'is', values: [team] }] },
    });
  });
});

const wider = (page: Page): Promise<number> =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test.describe('e2e:silence (stub)', () => {
  for (const width of [1440, 1000, 390]) {
    test(`the list, the form and the dialog fit at ${String(width)} px`, async ({ page }) => {
      await seedSilences(page);
      await page.setViewportSize({ width, height: 844 });
      await open(page, '/t/demo/alerts/silences');
      await expect(page.locator('[data-silence]')).toHaveCount(6);
      expect(await wider(page)).toBeLessThanOrEqual(0);
      await open(page, '/t/demo/alerts/silences/patch');
      await expect(page.locator('[data-muted-count]')).toBeVisible();
      expect(await wider(page)).toBeLessThanOrEqual(0);
      await open(page, '/t/demo/alerts/history?from=now-6h&to=now&refresh=off');
      await page.locator('[data-silence]').first().click();
      const form = page.getByRole('dialog', { name: /^Silence: / });
      await form.getByRole('button', { name: /^Another time/ }).click();
      await form.getByRole('radio', { name: 'Weekly' }).click();
      await animationsDone(page);
      expect(await wider(page)).toBeLessThanOrEqual(0);
      // Save is in sight, however much is above it.
      await expect(form.getByRole('button', { name: /^Silence every/ })).toBeInViewport({
        ratio: 1,
      });
      expect(
        await form.evaluate((e) => {
          const r = e.getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
        }),
      ).toBe(true);
    });
  }

  test('the page that makes one doesn’t scroll: what is in its cards does', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, '/t/demo/alerts/silences/new');
    await expect(page.getByRole('checkbox', { name: 'All alerts' })).toBeAttached();
    expect(
      await page.evaluate(() => document.documentElement.scrollHeight - innerHeight),
    ).toBeLessThanOrEqual(0);
  });
});

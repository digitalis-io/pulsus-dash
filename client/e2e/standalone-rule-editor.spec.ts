/**
 * `e2e:standalone-rule-editor` (#528 §5; ALR-099, ALR-100, ALR-101): the rule editor against the
 * http-mode BFF, its Postgres and the PulsusDB fake, in the window of the `queries-*` transcripts.
 * A rule written from scratch shows its backtest (#627): the chart, its handle and the four
 * figures; the handle's keys change the Condition value with no new backtest read, and Save writes
 * version 1 at that value. The condition types draw their handles; Explore's Create alert carries
 * the rate and the label filters in navigation state; Save paused creates the rule paused and
 * Resume turns it on at version 1; pin, detach and a conflict save only `links` or the draft; a pin
 * to a new chart adds a line panel to the board (its badge and "Alerts (1)"), a pin to a chart of
 * another query reads drifted at once, and Detach all clears the board; the screens pass axe in
 * both themes. Chromium only (`chromiumOnly`).
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { isBacktestPost } from './backtestPosts.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';
const WINDOW = `from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;
const RULES_API = '/api/dash/v1/alerting/rules';
/** A saved rule's editor URL (not `…/new`). */
const SAVED = /\/alerts\/rules\/(?!new\b)[a-z0-9-]+\?/;

interface WireRule {
  uid: string;
  version: number;
  etag: string;
  spec: Record<string, unknown> & { links?: { origin: boolean; refs: string[] }[] };
}

async function getRule(request: APIRequestContext, uid: string): Promise<WireRule> {
  const r = await request.get(`${RULES_API}/${uid}`);
  expect(r.status()).toBe(200);
  return (await r.json()) as WireRule;
}

async function deleteRule(request: APIRequestContext, uid: string | null): Promise<void> {
  if (uid === null) return;
  const r = await request.get(`${RULES_API}/${uid}`);
  if (r.status() !== 200) return;
  const { etag } = (await r.json()) as WireRule;
  await request.delete(`${RULES_API}/${uid}`, { headers: { 'If-Match': `"${etag}"` } });
}

const uidOf = (page: Page): string | null =>
  /\/alerts\/rules\/([a-z0-9-]+)/.exec(page.url())?.[1] ?? null;

/** Types the AC1 rule: A, B, C = A / B above 2 for 5m. */
async function typeRule(page: Page, title: string): Promise<void> {
  await page.getByRole('textbox', { name: 'Title' }).fill(title);
  await page.getByRole('textbox', { name: 'Owner team' }).fill('payments');
  const a = page.getByRole('textbox', { name: 'Query A' });
  await a.click();
  await page.keyboard.insertText('queries_select_rate');
  await page.getByRole('button', { name: 'Add query' }).click();
  const b = page.getByRole('textbox', { name: 'Query B' });
  await b.click();
  await page.keyboard.insertText('queries_insert_rate');
  await page.getByRole('button', { name: 'Add expression' }).click();
  const c = page.getByRole('textbox', { name: 'Expression C' });
  await c.fill('A / B');
  await c.press('Enter');
  // Nothing moves the condition to the last query: the author chooses it.
  await page.getByRole('button', { name: /Condition query/ }).click();
  await page.getByRole('option', { name: 'C · A / B' }).click();
  await page.getByRole('textbox', { name: 'Threshold value' }).fill('2');
  await page.getByRole('textbox', { name: 'For', exact: true }).fill('5m');
}

/** Waits for running animations (a dialog's fade, the sidebar's indicator), as a11y-rooms does. */
async function settled(page: Page): Promise<void> {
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
}

async function axe(page: Page, what: string): Promise<void> {
  await settled(page);
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  const bad = r.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
  expect(bad, what).toEqual([]);
}

test.describe('e2e:standalone-rule-editor (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let rule: string | null = null;
  let board: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteRule(request, rule);
    await deleteBoard(request, board);
    rule = null;
    board = null;
  });

  test('what is open outside after the data stopped, in the list and on the page', async ({
    page,
    request,
  }) => {
    const made = await request.post(RULES_API, {
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      data: {
        title: 'Checkout error ratio',
        ownerTeam: 'payments',
        kind: 'threshold',
        queries: [{ ref: 'A', lang: 'promql', text: 'queries_select_rate' }],
        condition: { type: 'threshold', ref: 'A', op: 'above', value: 1 },
        interval: '1m',
        for: '5m',
        severity: 'SEV1',
      },
    });
    expect(made.status()).toBe(201);
    rule = ((await made.json()) as WireRule).uid;
    const openOutside = { count: 1, since: Date.now() - 2 * 3_600_000, at: ['pagerduty'] };
    await page.route(`**${RULES_API}?*`, async (route) => {
      const r = await route.fetch();
      const body = (await r.json()) as { items: { uid: string }[] };
      const items = body.items.map((x) => (x.uid === rule ? { ...x, openOutside } : x));
      await route.fulfill({ response: r, json: { ...body, items } });
    });
    await page.route(`**${RULES_API}/${rule}`, async (route) => {
      const r = await route.fetch();
      await route.fulfill({ response: r, json: { ...((await r.json()) as object), openOutside } });
    });
    const says =
      /^Data stopped at .*\d\d:\d\d\. The incident at PagerDuty stays open until it is fine again or somebody closes it\.$/;
    await page.goto(`/t/demo/alerts/rules?${WINDOW}`);
    const line = page.locator(`[data-open-outside="${rule}"]`);
    await expect(line).toHaveText(says);
    for (const width of [1000, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      // The whole sentence is there to read: nothing of it is cut off.
      const cut = await line.locator('td').evaluate((e) => e.scrollWidth - e.clientWidth);
      expect(cut, `at ${String(width)}`).toBeLessThanOrEqual(0);
      await page.screenshot({ path: `test-results/open-outside-list-${String(width)}.png` });
    }
    await axe(page, 'the list');
    await page.getByRole('link', { name: 'Checkout error ratio' }).click();
    await expect(page.locator('[data-rule-editor] [data-open-outside]')).toHaveText(says);
    await page.screenshot({ path: 'test-results/open-outside-page.png' });
    await axe(page, 'the page');
  });

  test('create: the backtest, its handle, Save at its value', async ({ page, request }) => {
    test.setTimeout(180_000);
    let posts = 0;
    page.on('request', (r) => {
      if (isBacktestPost(r)) posts++;
    });
    await page.goto(`/t/demo/alerts/rules/new?${WINDOW}`);
    await typeRule(page, `Ratio ${crypto.randomUUID()}`);
    // (a) The backtest replaces the preview: its chart, its handle and the four figures.
    const chart = page.locator('[data-backtest-chart]');
    await expect(chart).toBeVisible();
    await expect(page.locator('[data-rule-preview]')).toHaveCount(0);
    const figures = page.locator('[data-backtest-figures]');
    await expect(figures).toHaveAttribute('data-fresh', 'current', { timeout: 60_000 });
    for (const name of [
      /^Would have fired/,
      /^Matched incidents/,
      /^Pages \/ month/,
      /^Median lead/,
    ]) {
      await expect(figures.getByText(name)).toBeVisible();
    }
    const handle = page.getByRole('slider', { name: 'Alert threshold' });
    await expect(handle).toBeVisible();
    await axe(page, 'editor with backtest');
    const first = posts;
    expect(first).toBeGreaterThan(0);
    const value = page.getByRole('textbox', { name: 'Threshold value' });
    await handle.focus();
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowUp');
    await expect(value).not.toHaveValue('2');
    const moved = Number(await value.inputValue());
    await expect(handle).toHaveAttribute('aria-valuenow', String(moved));
    await expect(figures).toHaveAttribute('data-fresh', 'current');
    expect(posts - first).toBe(0);
    await page.getByRole('button', { name: /^Save rule/ }).click();
    await expect(page).toHaveURL(SAVED);
    rule = uidOf(page);
    const saved = await getRule(request, rule ?? '');
    expect(saved.version).toBe(1);
    expect(saved.spec['condition']).toMatchObject({ value: moved });
    expect(saved.spec).not.toHaveProperty('links');
    await page.goto(`/t/demo/alerts/rules?link=standalone&${WINDOW}`);
    const row = page.locator('[data-rule-row]').filter({ hasText: String(saved.spec['title']) });
    await expect(row.getByText('Standalone')).toBeVisible();
  });

  test('conditions, rate off, filters', async ({ page, request }) => {
    test.setTimeout(120_000);
    await page.goto(`/t/demo/alerts/rules/new?${WINDOW}`);
    await typeRule(page, `Kinds ${crypto.randomUUID()}`);
    const chart = page.locator('[data-backtest-chart]');
    // The chart's crosshair is a slider too: count the alert handles only.
    const handles = chart.getByRole('slider', { name: /^Alert threshold/ });
    await expect(handles).toHaveCount(1, { timeout: 60_000 });
    await page.getByRole('radio', { name: 'Range' }).click();
    await page.getByRole('textbox', { name: 'Low value' }).fill('1');
    await page.getByRole('textbox', { name: 'High value' }).fill('3');
    await expect(handles).toHaveCount(2);
    for (const kind of ['Change', 'No data']) {
      await page.getByRole('radio', { name: kind }).click();
      await expect(handles).toHaveCount(0);
    }
    await expect(page.getByText(/\b(true|false)\b/)).toHaveCount(0);

    // Explore, rate off, a label filter: Create alert carries both in navigation state.
    await page.goto(
      `/t/demo/query/promql?${WINDOW}&q=http_requests_total&rate=off&f=job%3Dcheckout`,
    );
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Alert me' }).click();
    await expect(page).toHaveURL(/\/alerts\/rules\/new/);
    expect(page.url()).not.toContain('http_requests_total');
    expect(page.url()).not.toContain('job');
    await page.getByRole('textbox', { name: 'Title' }).fill(`Filtered ${crypto.randomUUID()}`);
    await page.getByRole('textbox', { name: 'Owner team' }).fill('payments');
    await page.getByRole('textbox', { name: 'Threshold value' }).fill('1');
    await expect(page.locator('[data-backtest-chart]')).toBeVisible();
    await page.getByRole('button', { name: /^Save rule/ }).click();
    await expect(page).toHaveURL(SAVED);
    rule = uidOf(page);
    const saved = await getRule(request, rule ?? '');
    expect(saved.spec['queries']).toEqual([
      { ref: 'A', lang: 'promql', text: 'http_requests_total', rate: 'off' },
    ]);
    expect(saved.spec['filters']).toEqual([{ label: 'job', value: 'checkout' }]);
    expect(page.url()).not.toContain('job');
  });

  test('save paused, then resume', async ({ page, request }) => {
    test.setTimeout(120_000);
    await page.goto(`/t/demo/alerts/rules/new?${WINDOW}`);
    await typeRule(page, `Paused ${crypto.randomUUID()}`);
    // (b) One create, paused.
    await page.getByRole('button', { name: 'Save paused' }).click();
    await expect(page).toHaveURL(SAVED);
    rule = uidOf(page);
    await expect(page.locator('[data-paused-chip]')).toHaveText('Paused');
    const paused = (await (await request.get(`${RULES_API}/${rule ?? ''}`)).json()) as WireRule & {
      paused: boolean;
    };
    expect(paused.paused).toBe(true);
    expect(paused.version).toBe(1);
    await page.getByRole('button', { name: 'Rule actions' }).click();
    await page.getByRole('menuitem', { name: 'Resume rule' }).click();
    await expect(page.locator('[data-paused-chip]')).toHaveCount(0);
    const live = (await (await request.get(`${RULES_API}/${rule ?? ''}`)).json()) as WireRule & {
      paused: boolean;
    };
    expect(live.paused).toBe(false);
    expect(live.version).toBe(1);
  });

  test('new chart, drift at pin, overlay badge, detach all', async ({ page, request }) => {
    test.setTimeout(180_000);
    const boardTitle = `New chart ${crypto.randomUUID()}`;
    board = await createBoard(request, boardTitle, [
      {
        id: 'p-1',
        title: 'Select rate',
        text: 'queries_select_rate',
        grid: [0, 0, 8, 12],
        vis: { kind: 'line' },
      },
      {
        id: 'p-2',
        title: 'Doubled ratio',
        text: '',
        grid: [0, 12, 8, 12],
        queries: [
          { ref: 'A', lang: 'promql', text: 'queries_select_rate * 2' },
          { ref: 'B', lang: 'promql', text: 'queries_insert_rate' },
          { ref: 'C', lang: 'expression', text: 'A / B' },
        ],
        vis: { kind: 'line' },
      },
    ]);
    const title = `Charted ${crypto.randomUUID()}`;
    await page.goto(`/t/demo/alerts/rules/new?${WINDOW}`);
    await typeRule(page, title);
    await page.getByRole('button', { name: /^Save rule/ }).click();
    await expect(page).toHaveURL(SAVED);
    rule = uidOf(page);
    const boardHead = async () =>
      (await (await request.get(`/api/dash/v1/boards/${board ?? ''}`)).json()) as {
        version: number;
        spec: {
          panels: {
            id: string;
            title: string;
            vis: { kind: string };
            queries?: { ref: string }[];
          }[];
        };
      };
    const before = await boardHead();

    // (c) Pin → New chart on this board.
    const pinTo = async (chart: string | RegExp) => {
      await page.getByRole('button', { name: 'Pin to a board…' }).click();
      const dialog = page.getByRole('dialog', { name: 'Pin to a board' });
      await dialog.getByRole('button', { name: /Board/ }).click();
      await page.getByRole('option', { name: boardTitle }).click();
      await dialog.locator('label').filter({ hasText: chart }).click();
      await dialog.getByRole('button', { name: 'Pin', exact: true }).click();
      await expect(dialog).toBeHidden();
    };
    await pinTo('New chart on this board');
    await expect(page.getByText(/^v2 ·/)).toBeVisible();
    const after = await boardHead();
    expect(after.version).toBe(before.version + 1);
    const added = after.spec.panels.find((p) => /^al-[a-z0-9]{8}$/.test(p.id));
    expect(added).toBeDefined();
    expect(added?.title).toBe(title);
    expect(added?.vis.kind).toBe('line');
    expect(added?.queries?.map((q) => q.ref)).toEqual(['A', 'B', 'C']);
    await expect(page.locator('[data-link-row="0"]')).toContainText('In sync');

    // (d) A chart with another query: drifted from the pin's own answer.
    await pinTo('Doubled ratio');
    await expect(page.getByText(/^v3 ·/)).toBeVisible();
    await expect(page.locator('[data-link-row="1"]')).toContainText(
      '≠ This chart shows a different query',
    );

    // The board: the new chart's badge and its Alerts (1) list.
    const id = added?.id ?? '';
    await page.goto(`/t/demo/board/${board}?${WINDOW}`);
    const chart = page.locator(`[data-panel-id="${id}"]`);
    await expect(chart.getByRole('button', { name: /^Alerts: / })).toHaveCount(1, {
      timeout: 30_000,
    });
    await chart.getByRole('button', { name: `Panel menu: ${title}` }).click();
    await page.getByRole('menuitem', { name: 'Alerts (1)' }).click();
    await expect(
      page.getByRole('dialog', { name: `Alerts: ${title}` }).getByText(title),
    ).toBeVisible();
    await page.keyboard.press('Escape');

    // (e) Detach all: no badge, no Alerts item; the rule is standalone.
    await page.goto(`/t/demo/alerts/rules/${rule ?? ''}?${WINDOW}`);
    await page.getByRole('button', { name: 'Detach all' }).click();
    await expect(page.getByText(/^v4 ·/)).toBeVisible();
    await page.goto(`/t/demo/board/${board}?${WINDOW}`);
    await expect(chart.getByRole('heading', { name: title })).toBeVisible();
    await expect(chart.getByRole('button', { name: /^Alerts: / })).toHaveCount(0);
    await chart.getByRole('button', { name: `Panel menu: ${title}` }).click();
    await expect(page.getByRole('menuitem', { name: /^Alerts \(/ })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.goto(`/t/demo/alerts/rules?link=standalone&${WINDOW}`);
    await expect(
      page.locator('[data-rule-row]').filter({ hasText: title }).getByText('Standalone'),
    ).toBeVisible();
  });

  test('pin, detach, conflict', async ({ page, request }) => {
    test.setTimeout(120_000);
    const boardTitle = `Pins ${crypto.randomUUID()}`;
    board = await createBoard(request, boardTitle, [
      {
        id: 'p-1',
        title: 'Ratio',
        text: '',
        grid: [0, 0, 8, 12],
        queries: [
          { ref: 'A', lang: 'promql', text: 'queries_select_rate' },
          { ref: 'B', lang: 'promql', text: 'queries_insert_rate' },
          { ref: 'C', lang: 'expression', text: 'A / B' },
        ],
        vis: { kind: 'line' },
      },
    ]);
    await page.goto(`/t/demo/alerts/rules/new?${WINDOW}`);
    await typeRule(page, `Pinned ${crypto.randomUUID()}`);
    await page.getByRole('button', { name: /^Save rule/ }).click();
    await expect(page).toHaveURL(SAVED);
    rule = uidOf(page);

    await page.getByRole('button', { name: 'Pin to a board…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Pin to a board' });
    await axe(page, 'pin dialog');
    await dialog.getByRole('button', { name: /Board/ }).click();
    await page.getByRole('option', { name: boardTitle }).click();
    // The radio input is visually hidden: choose the chart by its row.
    await dialog.locator('label').filter({ hasText: 'Ratio' }).click();
    await expect(dialog.getByRole('radio', { name: /Ratio/ })).toBeChecked();
    await dialog.getByRole('button', { name: 'Pin', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText(/^v2 ·/)).toBeVisible();
    const v2 = await getRule(request, rule ?? '');
    expect(v2.version).toBe(2);
    expect(v2.spec.links?.[0]).toMatchObject({ origin: false, refs: ['C'] });
    expect(v2.spec['ownerTeam']).toBe('payments');
    // The server's link state (#674); the client compare shows only while it is unverified.
    await expect(page.locator('[data-link-row="0"]')).toContainText('In sync');

    await page
      .locator('[data-link-row="0"]')
      .getByRole('button', { name: /^Detach/ })
      .click();
    await expect(page.getByText(/^v3 ·/)).toBeVisible();
    const v3 = await getRule(request, rule ?? '');
    expect(v3.spec).not.toHaveProperty('links');

    // Another writer saves; Save mine keeps the draft as the next version.
    const put = await request.put(`${RULES_API}/${rule ?? ''}`, {
      headers: { 'If-Match': `"${v3.etag}"` },
      data: { spec: { ...v3.spec, for: '10m' } },
    });
    expect(put.status()).toBe(200);
    await page.getByRole('textbox', { name: 'Title' }).fill(`Mine ${crypto.randomUUID()}`);
    await page.getByRole('button', { name: /^Save rule/ }).click();
    const conflict = page.getByRole('dialog');
    await expect(conflict.getByText(/Version 4 was saved by/)).toBeVisible();
    await axe(page, 'conflict dialog');
    await conflict.getByRole('button', { name: 'Save mine as version 5' }).click();
    await expect(page.getByText(/^v5 ·/)).toBeVisible();
  });

  test('a11y', async ({ page }) => {
    test.setTimeout(120_000);
    for (const theme of ['dark', 'light'] as const) {
      // The theme as the app reads it at start (a11y-rooms does the same).
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await page.goto(`/t/demo/alerts/rules?${WINDOW}`);
      await expect(page.getByRole('heading', { level: 1, name: 'Rules' })).toBeVisible();
      await axe(page, `rules ${theme}`);
      await page.goto(`/t/demo/alerts/rules/new?${WINDOW}`);
      await expect(page.getByRole('textbox', { name: 'Title' })).toBeVisible();
      await axe(page, `editor ${theme}`);
      // The guard dialog traps focus and returns it.
      await page.getByRole('textbox', { name: 'Title' }).fill('draft');
      const boards = page.getByRole('link', { name: 'Boards' });
      await boards.focus();
      await boards.press('Enter');
      const guard = page.getByRole('dialog', { name: 'Discard unsaved changes?' });
      await expect(guard).toBeVisible();
      await axe(page, `guard ${theme}`);
      for (let i = 0; i < 4; i++) await page.keyboard.press('Tab');
      expect(await guard.evaluate((d) => d.contains(document.activeElement))).toBe(true);
      await page.keyboard.press('Escape');
      await expect(guard).toBeHidden();
      await expect(boards).toBeFocused();
      // Leave through the guard, so the next round's navigation meets no unsaved draft.
      await boards.press('Enter');
      await guard.getByRole('button', { name: 'Discard changes' }).click();
      await expect(page).toHaveURL(/\/t\/demo\/boards/);
    }
  });
});

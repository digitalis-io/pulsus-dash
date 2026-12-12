/**
 * `e2e:standalone-rule-editor` (#528 §5; ALR-099, ALR-100, ALR-101): the rule editor against the
 * http-mode BFF, its Postgres and the PulsusDB fake, in the window of the `queries-*` transcripts.
 * A rule written from scratch previews the evaluator's planned text at the rule's step and saves
 * as version 1 without links; the condition types draw their lines; Explore's Create alert carries
 * the rate and the label filters in navigation state; pin, detach and a conflict save only
 * `links` or the draft; the screens pass axe in both themes. Chromium only (`chromiumOnly`).
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { fakeRequests } from './fake.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';
const WINDOW = `from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;
const RULES_API = '/api/dash/v1/alerting/rules';
const RATIO = '(queries_select_rate\n) / (queries_insert_rate\n)';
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

  test('create', async ({ page, request }) => {
    test.setTimeout(120_000);
    const before = (
      await fakeRequests(request, { path: '/api/v1/query_range', query: RATIO, step: '60' })
    ).length;
    await page.goto(`/t/demo/alerts/rules/new?${WINDOW}`);
    await typeRule(page, `Ratio ${crypto.randomUUID()}`);
    await expect(page.locator('[data-rule-preview] [data-frame-ready="true"]')).toHaveCount(1);
    await expect
      .poll(
        async () =>
          (await fakeRequests(request, { path: '/api/v1/query_range', query: RATIO, step: '60' }))
            .length,
      )
      .toBeGreaterThan(before);
    await expect(page.getByText('Step 1m (the rule’s)')).toBeVisible();
    await page.getByRole('button', { name: /^Save rule/ }).click();
    await expect(page).toHaveURL(SAVED);
    rule = uidOf(page);
    const saved = await getRule(request, rule ?? '');
    expect(saved.version).toBe(1);
    expect(saved.spec).not.toHaveProperty('links');
    await page.goto(`/t/demo/alerts/rules?link=standalone&${WINDOW}`);
    const row = page.locator('[data-rule-row]').filter({ hasText: String(saved.spec['title']) });
    await expect(row.getByText('Standalone')).toBeVisible();
  });

  test('conditions, rate off, filters', async ({ page, request }) => {
    test.setTimeout(120_000);
    await page.goto(`/t/demo/alerts/rules/new?${WINDOW}`);
    await typeRule(page, `Kinds ${crypto.randomUUID()}`);
    const preview = page.locator('[data-rule-preview]');
    await expect(preview.locator('[data-frame-ready="true"]')).toHaveCount(1);
    await expect(preview).toHaveAttribute('data-threshold-lines', '1');
    await page.getByRole('radio', { name: 'Range' }).click();
    await page.getByRole('textbox', { name: 'Low value' }).fill('1');
    await page.getByRole('textbox', { name: 'High value' }).fill('3');
    await expect(preview).toHaveAttribute('data-threshold-lines', '2');
    for (const kind of ['Change', 'No data']) {
      await page.getByRole('radio', { name: kind }).click();
      await expect(preview).toHaveAttribute('data-threshold-lines', '0');
      await expect(
        preview.getByText(
          'Change and No data have no line; the backtest shows when they would fire',
        ),
      ).toBeVisible();
    }
    await expect(page.getByText('Backtest arrives with the next alerting release.')).toBeVisible();
    await expect(page.getByText(/\b(true|false)\b/)).toHaveCount(0);

    // Explore, rate off, a label filter: Create alert carries both in navigation state.
    await page.goto(
      `/t/demo/explore/metrics?${WINDOW}&q=http_requests_total&rate=off&f=job%3Dcheckout`,
    );
    await page.getByRole('button', { name: 'Create alert' }).click();
    await expect(page).toHaveURL(/\/alerts\/rules\/new/);
    expect(page.url()).not.toContain('http_requests_total');
    expect(page.url()).not.toContain('job');
    await page.getByRole('textbox', { name: 'Title' }).fill(`Filtered ${crypto.randomUUID()}`);
    await page.getByRole('textbox', { name: 'Owner team' }).fill('payments');
    await page.getByRole('textbox', { name: 'Threshold value' }).fill('1');
    await expect
      .poll(
        async () =>
          (
            await fakeRequests(request, {
              path: '/api/v1/query_range',
              query: 'http_requests_total{job="checkout"}',
            })
          ).length,
      )
      .toBeGreaterThan(0);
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

/**
 * `golden:rule-editor` (#528 §5, §4.6; #627): the rule editor of a paused SEV1 rule (its Paused chip
 * and its backtest row) at 1440 and 1000 px in the dark and light themes, its two dialogs focused,
 * and a new draft's footer with Save paused. The first baselines were checked against mockup 50
 * (`designs/mockups/50-standalone-rule-editor*.svg`). The page's clock is fixed at the end of the
 * transcripts' hour, so the backtest's window (it ends when the editor opens) is the same on every
 * run. Besides the pixels: the Condition card's 3 px strip is `--failing`, the cards carry the card
 * elevation and the footer is sticky. Chromium only (pixel goldens, T05-005).
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';
const WINDOW = `from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;
const RULES_API = '/api/dash/v1/alerting/rules';

const SPEC = {
  title: 'Checkout query ratio',
  ownerTeam: 'payments',
  kind: 'threshold',
  queries: [
    { ref: 'A', lang: 'promql', text: 'queries_select_rate' },
    { ref: 'B', lang: 'promql', text: 'queries_insert_rate' },
    { ref: 'C', lang: 'expression', text: 'A / B' },
  ],
  condition: { type: 'threshold', ref: 'C', op: 'above', value: 1.5 },
  // On the transcripts' 30 min samples, so the backtest draws a line.
  interval: '30m',
  for: '5m',
  severity: 'SEV1',
  labels: { team: 'payments' },
  annotations: {
    summary: 'Selects outpace inserts',
    runbook_url: 'https://runbooks.example/checkout',
  },
};

async function theme(page: Page, t: 'dark' | 'light'): Promise<void> {
  await page.evaluate((x) => {
    document.documentElement.dataset['theme'] = x;
  }, t);
}

async function ready(page: Page): Promise<void> {
  await expect(page.getByRole('textbox', { name: 'Title' })).toHaveValue(SPEC.title);
  await expect(page.locator('[data-backtest-chart] [data-frame-ready="true"]')).toHaveCount(1, {
    timeout: 60_000,
  });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

test.describe('golden:rule-editor (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    if (uid === null) return;
    const r = await request.get(`${RULES_API}/${uid}`);
    if (r.status() === 200) {
      const { etag } = (await r.json()) as { etag: string };
      await request.delete(`${RULES_API}/${uid}`, { headers: { 'If-Match': `"${etag}"` } });
    }
    uid = null;
  });

  test('golden:rule-editor', async ({ page, request }) => {
    test.setTimeout(180_000);
    // Created paused (#627): the header shows the Paused chip.
    const created = await request.post(`${RULES_API}?paused=true`, { data: { spec: SPEC } });
    expect(created.status()).toBe(201);
    uid = ((await created.json()) as { uid: string }).uid;
    // The Notifications card says where the rule goes (#764): a fixed answer, whatever other specs
    // have made.
    await page.route('**/api/dash/v1/alerting/routing/destinations', (r) =>
      r.fulfill({
        json: {
          ...{ version: 1, routedVersion: 1, draft: false, scope: 'all', routes: [], labels: [] },
          ...{ moved: 0, mayMove: 0, nobody: 0 },
          rules: [
            {
              uid,
              title: SPEC.title,
              labels: SPEC.labels,
              depends: [],
              now: [
                {
                  at: [0],
                  routeId: 'r1',
                  routeName: '',
                  ownerOfOrigin: false,
                  certain: true,
                  contactPoint: { uid: 'oncall', name: 'payments-oncall' },
                },
              ],
            },
          ],
        },
      }),
    );
    // The backtest's window ends when the editor opens: the same instant on every run.
    await page.clock.setFixedTime(new Date(TO));
    for (const width of [1440, 1000]) {
      await page.setViewportSize({ width, height: 1000 });
      for (const t of ['dark', 'light'] as const) {
        await page.goto(`/t/demo/alerts/rules/${uid}?${WINDOW}`);
        await ready(page);
        // After the app has mounted: its own theme setting runs on mount.
        await theme(page, t);
        await page.waitForTimeout(300);
        const strip = page.locator('[data-condition-strip]');
        expect(await strip.evaluate((el) => getComputedStyle(el).height)).toBe('3px');
        const failing = await page.evaluate(() =>
          getComputedStyle(document.documentElement).getPropertyValue('--failing').trim(),
        );
        const stripColour = await strip.evaluate((el) => getComputedStyle(el).backgroundColor);
        const probe = await page.evaluate((c) => {
          const d = document.createElement('div');
          d.style.backgroundColor = c;
          document.body.append(d);
          const v = getComputedStyle(d).backgroundColor;
          d.remove();
          return v;
        }, failing);
        expect(stripColour).toBe(probe);
        const card = page.locator('[data-rule-card]').first();
        expect(await card.evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe('none');
        const footer = page.locator('[data-rule-footer]');
        expect(await footer.evaluate((el) => getComputedStyle(el).position)).toBe('sticky');
        // The whole page in the viewport, so the sticky footer sits at its foot.
        const height = await page.evaluate(() => document.documentElement.scrollHeight);
        await page.setViewportSize({ width, height });
        await page.evaluate(() => {
          document.getAnimations().forEach((a) => {
            a.finish();
          });
        });
        await expect(page).toHaveScreenshot(`rule-editor-${String(width)}-${t}.png`, {
          // The Rule as YAML card (#672) shows the rule's uid, new on every run. Whether the rule was evaluated by now is chance:
          // it is said behind all else, so nothing moves.
          mask: [page.locator('[data-rule-times]'), page.locator('[data-rule-yaml]')],
        });
        await page.setViewportSize({ width, height: 1000 });
        if (width === 1440) {
          await page.getByRole('button', { name: 'Pin to a board…' }).click();
          const pin = page.getByRole('dialog', { name: 'Pin to a board' });
          await expect(pin).toBeVisible();
          await page.evaluate(() => {
            document.getAnimations().forEach((a) => {
              a.finish();
            });
          });
          await expect(pin).toHaveScreenshot(`rule-editor-pin-${t}.png`);
          await page.keyboard.press('Escape');
          await expect(pin).toBeHidden();
          // Another writer saves; this save conflicts.
          const head = (await (await request.get(`${RULES_API}/${uid}`)).json()) as {
            etag: string;
            spec: typeof SPEC;
          };
          const put = await request.put(`${RULES_API}/${uid}`, {
            headers: { 'If-Match': `"${head.etag}"` },
            data: { spec: { ...head.spec, for: t === 'dark' ? '10m' : '15m' } },
          });
          expect(put.status()).toBe(200);
          await page.getByRole('textbox', { name: 'Title' }).fill(`${SPEC.title} edited`);
          await page.getByRole('button', { name: /^Save rule/ }).click();
          const conflict = page.getByRole('dialog');
          await expect(conflict.getByText(/was saved by/)).toBeVisible();
          await page.evaluate(() => {
            document.getAnimations().forEach((a) => {
              a.finish();
            });
          });
          await expect(conflict).toHaveScreenshot(`rule-editor-conflict-${t}.png`);
          await conflict.getByRole('button', { name: 'Load their version' }).click();
          await expect(conflict).toBeHidden();
        }
      }
    }
    // A new draft: Save paused beside Save rule.
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`/t/demo/alerts/rules/new?${WINDOW}`);
    await expect(page.getByRole('button', { name: 'Save paused' })).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await expect(page.locator('[data-rule-footer]')).toHaveScreenshot('rule-editor-new-footer.png');
  });
});

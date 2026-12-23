/**
 * `e2e:backtest-one-level` (#814, ADR-0087): PulsusDB answers a longer request from a coarser
 * rollup level. The fake's `one_level` series is the level that a request of its length would get,
 * so the values of a rule's backtest are the levels its parts came from: one, for 7 days (the
 * default) and for 30, with every read of one length and at most three at a time. The short read it
 * is compared with is raw, so 7 days say that the data is averaged; 30 days always do. On the
 * http-mode BFF; Chromium only.
 */
import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';

const HOUR = 3_600_000;

test.describe('e2e:backtest-one-level (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== 'chromium', 'chromium only (#814)');
  });

  test('7 and 30 days: one level each, and the note', async ({ page }) => {
    test.setTimeout(180_000);
    const reads: { length: number; days: string }[] = [];
    let days = '7';
    let open = 0;
    let most = 0;
    const isRead = (url: string): boolean => /\/alerting\/backtest$/.test(new URL(url).pathname);
    page.on('request', (r) => {
      if (!isRead(r.url())) return;
      const b = r.postDataJSON() as { from: number; to: number };
      reads.push({ length: b.to - b.from, days });
      most = Math.max(most, ++open);
    });
    const ended = (r: { url(): string }): void => {
      if (isRead(r.url())) open--;
    };
    page.on('requestfinished', ended);
    page.on('requestfailed', ended);

    await page.goto('/t/demo/alerts/rules/new?from=now-1h&to=now&refresh=off');
    await page.getByRole('textbox', { name: 'Title' }).fill(`Level ${crypto.randomUUID()}`);
    await page.getByRole('textbox', { name: 'Owner team' }).fill('payments');
    await page.getByRole('textbox', { name: 'Query A' }).click();
    await page.keyboard.insertText(`one_level{run="${crypto.randomUUID()}"}`);
    await page.keyboard.press('ControlOrMeta+Enter');
    await page.getByRole('textbox', { name: 'Threshold value' }).fill('2');

    const chart = page.locator('[data-backtest-chart]');
    const figures = page.locator('[data-backtest-figures]');
    const oneLevel = async (): Promise<void> => {
      await expect(figures).toHaveAttribute('data-fresh', 'current', { timeout: 60_000 });
      await expect(chart.locator('canvas').first()).toHaveAttribute(
        'aria-label',
        /Min 60, max 60,/,
      );
    };
    await expect(chart.getByRole('radio', { name: '7 d', exact: true })).toBeChecked();
    await oneLevel();
    await expect(chart.getByText(/^Simulated on averaged data: /)).toBeVisible();

    days = '30';
    await chart.getByRole('radio', { name: '30 d', exact: true }).click();
    await expect(chart.getByText(/^[1-9]\d* of 32$/)).toBeVisible();
    await oneLevel();
    await expect(chart.getByText(/^Over 30 days this may use averaged data: /)).toBeVisible();

    const of = (d: string) => reads.filter((r) => r.days === d && r.length >= HOUR);
    expect(new Set(of('7').map((r) => r.length)).size).toBe(1);
    expect(new Set(of('30').map((r) => r.length)).size).toBe(1);
    // 7 days of 6 h reads and one of under an hour; 30 days of 23 h reads.
    expect(of('7')).toHaveLength(29);
    expect(reads.filter((r) => r.length < HOUR).map((r) => r.days)).toEqual(['7']);
    expect(of('30')).toHaveLength(32);
    expect(most).toBeLessThanOrEqual(3);
  });
});

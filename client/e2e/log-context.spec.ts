/**
 * `e2e:log-context` (T26 §10; T26-023, T26-024; #373; Chromium): a board Logs panel over the fake's
 * 40 lines (`logs-context-1h`), four of them a payments timeout at ordinals 3, 20, 25 and 37. Filter
 * lines `timeout` with Display › Context lines › 5 shows each hit with five held rows each side:
 * the runs 0–8, 15–30 (two hits merged) and 32–39 (clipped to the held rows), the gaps of 6 and 1
 * rows before 15 and 32, the hits marked "match" and the count still the hits. Esc in the field
 * clears the filter and the context: the unfiltered list, and Context back to None.
 */
import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';

/** 2026-01-01T12:00Z: the window of the log transcripts. */
const L0 = Date.UTC(2026, 0, 1, 12);
const HOUR = 3_600_000;
const ROW = 24;

function boardUrl(uid: string): string {
  const e = (ms: number) => encodeURIComponent(new Date(ms).toISOString());
  return `/t/demo/board/${uid}?from=${e(L0)}&to=${e(L0 + HOUR)}&refresh=off`;
}

const range = (a: number, b: number): number[] =>
  Array.from({ length: b - a + 1 }, (_, i) => a + i);

test.describe('e2e:log-context (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  test('e2e:log-context', async ({ page, request }, info) => {
    test.setTimeout(90_000);
    const uid = await createBoard(request, `LC ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'K',
        text: '{app="context"}',
        grid: [0, 0, 12, 24],
        lang: 'logql',
        vis: { kind: 'logs' },
      },
    ]);
    try {
      await page.goto(boardUrl(uid));
      await page.locator('html[data-shell-ready="true"]').waitFor();
      const panel = page.locator('[data-panel]');
      await expect(panel.locator('[data-log-row]').first()).toBeVisible();

      // Context lines are offered only once the filter has text.
      const display = panel.getByRole('button', { name: 'Display' });
      await display.click();
      const two = page.getByRole('menuitemradio', { name: /^2/ });
      await expect(two).toHaveAttribute('aria-disabled', 'true');
      await page.keyboard.press('Escape');

      const field = panel.getByRole('searchbox', { name: 'Filter lines' });
      await field.fill('timeout');
      await expect(panel.locator('[data-log-filter-count]')).toHaveText('4 of 40');
      const derived = panel.locator('[data-log-derived]');
      const rows = derived.locator('[data-log-row]');
      await expect(rows).toHaveCount(4);

      // Display › Context lines › 5, from the keyboard (Enter picks it and closes the menu).
      await display.click();
      const five = page.getByRole('menuitemradio', { name: /^5/ });
      await five.focus();
      await page.keyboard.press('Enter');
      await expect(five).toHaveCount(0);
      const want = [...range(0, 8), ...range(15, 30), ...range(32, 39)];
      await expect
        .poll(() => rows.evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-ord')))))
        .toEqual(want);
      // The count stays the hits; the hits carry the mark and the hidden "match".
      await expect(panel.locator('[data-log-filter-count]')).toHaveText('4 of 40');
      const hits = await derived
        .locator('[data-log-row][data-log-hit]')
        .evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-ord'))));
      expect(hits).toEqual([3, 20, 25, 37]);
      const row = (o: number) => derived.locator(`[data-log-row][data-ord="${String(o)}"]`);
      await expect(row(20)).toContainText('match');
      // The gaps: 6 rows before 15, 1 before 32; each gap row is 29 px.
      const gaps = await derived
        .locator('[data-log-row][data-log-gap]')
        .evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-ord'))));
      expect(gaps).toEqual([15, 32]);
      await expect(row(15)).toContainText('6 lines skipped');
      await expect(row(32)).toContainText('1 line skipped');
      const h15 = await row(15).evaluate((e) => e.getBoundingClientRect().height);
      const h16 = await row(16).evaluate((e) => e.getBoundingClientRect().height);
      expect(h15).toBe(ROW + 5);
      expect(h16).toBe(ROW);
      // Context rows are muted, hits are not.
      const color = (o: number) =>
        row(o)
          .locator('[data-log-line]')
          .evaluate((e) => getComputedStyle(e).color);
      expect(await color(19)).not.toBe(await color(20));

      // Esc in the field clears the filter and the context.
      await field.focus();
      await page.keyboard.press('Escape');
      await expect(field).toHaveValue('');
      await expect(derived).toHaveCount(0);
      await expect(panel.locator('[data-log-scroller=""]')).not.toHaveAttribute('inert');
      await display.click();
      await expect(page.getByRole('menuitemradio', { name: /^None/ })).toHaveAttribute(
        'aria-checked',
        'true',
      );
      await page.keyboard.press('Escape');
      // The filter again: the hits alone.
      await field.fill('timeout');
      await expect(rows).toHaveCount(4);
    } finally {
      await deleteBoard(request, uid);
    }
  });
});

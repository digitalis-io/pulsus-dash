/**
 * `e2e:prom-page-reads` (T07-038): what the small charts of the PromQL page ask the server for, on a source with 2,000
 * metrics: 12 names a read, one read at once, nothing for rows that were scrolled past, nothing at a refresh.
 */
import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { open } from './helpers.ts';

const NAMES = Array.from({ length: 2_000 }, (_, i) => `made_${String(i).padStart(4, '0')}_level`);
const WHOLE = { as_of: Date.now(), completeness: { truncated: false } };

test.describe('e2e:prom-page-reads', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  test('500 rows scrolled past', async ({ page }) => {
    const reads: string[][] = [];
    let running = 0;
    let most = 0;
    const lists: string[] = [];
    await page.route('**/api/dash/v1/lists/names?*', (route) => {
      const ask = route.request().postDataJSON() as { what: string; after?: string };
      lists.push(`${ask.what} ${ask.after ?? ''}`.trim());
      const from = Number(ask.after ?? 0);
      const names = ask.what === 'labels' ? [] : NAMES;
      const items = names.slice(from, from + 100).map((name) => ({
        name,
        type: 'gauge',
        help: 'Made up.',
        series: { n: 5_000, is: 'exact' },
        uses: 0,
        checked: true,
        many: false,
      }));
      const next = from + 100 < names.length ? { next: String(from + 100) } : {};
      const total = { n: names.length, is: 'exact' };
      return route.fulfill({
        json: { ...WHOLE, items, listed: 'all', min_find: 1, missing: [], total, ...next },
      });
    });
    await page.route('**/api/dash/v1/prom/previews?*', async (route) => {
      const { names, to } = route.request().postDataJSON() as { names: string[]; to: number };
      reads.push(names);
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 250));
      running--;
      const points = Array.from({ length: 60 }, (_, i) => i % 9);
      const previews = names.map((name) => ({ name, points }));
      const step = 60_000;
      await route
        .fulfill({ json: { ...WHOLE, as_of: to, step, from: to - 59 * step, to, previews } })
        .catch(() => undefined);
    });
    await open(page, '/t/demo/query/promql?from=now-1h&to=now&refresh=off');
    const list = page.locator('[data-tray="metric"] [data-scroll-fade]');
    const lines = page.locator('[data-tray="metric"] [data-mini-line]');
    await expect.poll(() => lines.count()).toBeGreaterThan(10);
    await page.waitForTimeout(600);
    const onOpening = reads.length;
    expect(onOpening).toBeLessThanOrEqual(2);
    // Of 2,000 metrics the first hundred.
    expect(lists.toSorted()).toEqual(['labels', 'metrics']);
    const box = await list.boundingBox();
    if (box === null) throw new Error('no list');
    await page.mouse.move(box.x + 80, box.y + 80);
    for (let i = 0; i < 100; i++) {
      await page.mouse.wheel(0, 140);
      await page.waitForTimeout(16);
    }
    await expect.poll(() => lines.count()).toBeGreaterThan(10);
    await page.waitForTimeout(600);
    const after = reads.slice(onOpening);
    expect(after.length).toBeLessThanOrEqual(2);
    // Only of the rows where it came to rest.
    for (const n of after.flat()) expect(NAMES.indexOf(n)).toBeGreaterThan(480);
    for (const n of reads) expect(n.length).toBeLessThanOrEqual(12);
    expect(most).toBe(1);
    // The others came as the end came near, each page once.
    const pages = lists.filter((l) => l.startsWith('metrics '));
    expect(pages.length).toBeGreaterThan(3);
    expect(new Set(pages).size).toBe(pages.length);
    const n = reads.length;
    await page.getByRole('button', { name: 'Refresh now' }).click();
    await page.waitForTimeout(700);
    expect(reads).toHaveLength(n);
  });
});

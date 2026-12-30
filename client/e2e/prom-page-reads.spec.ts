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
    await page.route('**/api/dash/v1/prom/start?*', (route) => {
      const metrics = NAMES.map((name) => ({
        name,
        type: 'gauge',
        help: 'Made up.',
        unit: '',
        series: 5_000,
        uses: 0,
      }));
      const isLabels = route.request().url().includes('want=labels');
      return route.fulfill({
        json: { ...WHOLE, missing: [], ...(isLabels ? { labels: [], sampled: 0 } : { metrics }) },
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
    const n = reads.length;
    await page.getByRole('button', { name: 'Refresh now' }).click();
    await page.waitForTimeout(700);
    expect(reads).toHaveLength(n);
  });
});

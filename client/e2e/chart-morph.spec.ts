/**
 * `e2e:chart-morph` (the range morph) on Explore › Metrics (stub): a quick range morphs the line
 * chart's camera from the old window to the new one, so frames are drawn at windows between them
 * (the frame host's `data-view`, set from each drawn frame's summary), ending at the new window.
 * Under reduced motion the chart cuts: every frame drawn after the change is at the new window.
 * Chromium only.
 */
import { expect, test, type Page } from '@playwright/test';
import { EXPLORE_RESULT, open, openPicker, T } from './helpers.ts';

const HOUR = 3_600_000;

/** Records every `data-view` of the page's first chart frame from now on. */
async function watchViews(page: Page): Promise<void> {
  await page.evaluate(() => {
    const host = document.querySelector('[data-chart-frame][data-frame-id]');
    if (!(host instanceof HTMLElement)) throw new Error('no chart frame host');
    const seen: string[] = [];
    (window as unknown as { __views: string[] }).__views = seen;
    new MutationObserver(() => {
      const v = host.dataset['view'];
      if (v !== undefined) seen.push(v);
    }).observe(host, { attributes: true, attributeFilter: ['data-view'] });
  });
}

const views = (page: Page): Promise<[number, number][]> =>
  page.evaluate(() =>
    (window as unknown as { __views: string[] }).__views.map(
      (v) => v.split(':').map(Number) as [number, number],
    ),
  );

async function ready(page: Page): Promise<void> {
  await open(page, EXPLORE_RESULT);
  await expect(page.locator('[data-chart-frame][data-frame-ready="true"]').first()).toBeVisible();
  await expect(page.locator('[data-chart-frame][data-view]').first()).toHaveAttribute(
    'data-view',
    `${String(T - HOUR)}:${String(T)}`,
  );
}

async function pickLast6h(page: Page): Promise<void> {
  const dialog = await openPicker(page);
  await dialog.getByRole('option', { name: 'Last 6 hours' }).click();
}

test.describe('e2e:chart-morph', () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== 'chromium', 'chromium only');
  });

  test('a quick range morphs through intermediate windows', async ({ page }) => {
    await ready(page);
    await watchViews(page);
    await pickLast6h(page);
    const [from, to] = [T - 6 * HOUR, T];
    await expect.poll(async () => (await views(page)).at(-1)).toEqual([from, to]);
    const between = (await views(page)).filter(([f]) => f < T - HOUR && f > from);
    expect(between.length, 'frames drawn at intermediate windows').toBeGreaterThan(2);
  });

  test('reduced motion cuts', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await ready(page);
    await watchViews(page);
    await pickLast6h(page);
    await expect.poll(async () => (await views(page)).at(-1)).toEqual([T - 6 * HOUR, T]);
    // Every frame drawn after the change is at the new window.
    for (const v of await views(page)) expect(v).toEqual([T - 6 * HOUR, T]);
  });
});

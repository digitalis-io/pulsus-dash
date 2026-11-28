/**
 * `e2e:chart-morph` (the range morph): changing the time range with a quick range morphs a line
 * chart's camera from the old window to the new one, so frames are drawn at windows between them
 * (the frame host's `data-view`, set from each drawn frame's summary), ending at the new window;
 * under reduced motion the chart cuts, with no frame in between. Chromium only.
 */
import { expect, test, type Page } from '@playwright/test';
import {
  GALLERY_FROM,
  GALLERY_TO,
  GALLERY_URL,
  galleryReady,
  open,
  openPicker,
  T,
} from './helpers.ts';

const HOUR = 3_600_000;

/** Records every `data-view` of the gallery's first line chart from now on. */
async function watchViews(page: Page): Promise<void> {
  await page.evaluate(() => {
    const host = document.querySelector('[data-gallery-id="line-1"] [data-frame-id]');
    if (!(host instanceof HTMLElement)) throw new Error('no line-1 frame host');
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

async function pickLast3h(page: Page): Promise<void> {
  const dialog = await openPicker(page);
  await dialog.getByRole('option', { name: 'Last 3 hours' }).click();
}

test.describe('e2e:chart-morph', () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== 'chromium', 'chromium only');
  });

  test('a quick range morphs through intermediate windows', async ({ page }) => {
    await open(page, GALLERY_URL);
    await galleryReady(page);
    await watchViews(page);
    await pickLast3h(page);
    const [from, to] = [T - 3 * HOUR, T];
    await expect.poll(async () => (await views(page)).at(-1)).toEqual([from, to]);
    const between = (await views(page)).filter(
      ([f, t]) => f < GALLERY_FROM && f > from && t > GALLERY_TO && t < to,
    );
    expect(between.length, 'frames drawn at intermediate windows').toBeGreaterThan(2);
  });

  test('reduced motion cuts', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page, GALLERY_URL);
    await galleryReady(page);
    await watchViews(page);
    await pickLast3h(page);
    await expect.poll(async () => (await views(page)).at(-1)).toEqual([T - 3 * HOUR, T]);
    // Every frame drawn after the change is at the new window.
    for (const v of await views(page)) expect(v).toEqual([T - 3 * HOUR, T]);
  });
});

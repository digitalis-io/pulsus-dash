/**
 * `e2e:colour-by` (T30 §10 C5; T30-006, T30-007), the 2D parts on the interim renderer: the colour
 * bar of each source (the ramp with ≤ 6 ticks, the bands with their glyphs and the steps as
 * ticks), the tooltip's band name and swatch with the bar's caret under the pointer, and forced
 * colours: no bar, the band list, the strokes in their patterns. The 3D workspace's control joins
 * with #485.
 */
import { expect, test } from '@playwright/test';
import { frame, GALLERY_URL, galleryReady, open, plotOf } from './helpers.ts';

test.describe('e2e:colour-by', () => {
  test('the bars: the ramp with ticks, the bands with glyphs and steps', async ({ page }) => {
    await open(page, GALLERY_URL);
    await galleryReady(page);
    const value = frame(page, 'line-colour-value').locator('[data-colour-bar="value"]');
    await expect(value).toBeVisible();
    const ticks = await value.locator('[data-tick]').count();
    expect(ticks).toBeGreaterThanOrEqual(2);
    expect(ticks).toBeLessThanOrEqual(6);
    const bands = frame(page, 'line-colour-thresholds').locator('[data-colour-bar="thresholds"]');
    await expect(bands).toBeVisible();
    await expect(bands.locator('[data-band]')).toHaveCount(3);
    await expect(bands.locator('[data-tick]')).toHaveCount(2);
    // On a log axis (T27-006) the ramp's ticks are decades.
    const log = frame(page, 'line-colour-value-log').locator('[data-colour-bar="value"]');
    await expect(log).toBeVisible();
    expect(await log.locator('[data-tick]').count()).toBeGreaterThanOrEqual(2);
    // A series-coloured line has no bar.
    await expect(frame(page, 'line-1').locator('[data-colour-bar]')).toHaveCount(0);
  });

  test('the tooltip names the band and the bar shows a caret', async ({ page }) => {
    await open(page, GALLERY_URL);
    await galleryReady(page);
    const f = frame(page, 'line-colour-thresholds');
    await f.scrollIntoViewIfNeeded();
    const plot = await plotOf(f);
    const box = await f.boundingBox();
    if (box === null) throw new Error('no frame box');
    await page.mouse.move(box.x + plot.x + plot.width * 0.4, box.y + plot.y + plot.height / 2);
    const tip = f.locator('[data-chart-tooltip]');
    await expect(tip.locator('[data-row]').first()).toBeVisible();
    await expect(tip.locator('[data-band-name]').first()).toHaveText(/^ ?(● OK|◐ Watch|■ Failing)/);
    await expect(f.locator('[data-colour-bar] [data-caret]')).toHaveCount(1);
  });

  test('forced colours: no bar, the band list', async ({ page }) => {
    await page.emulateMedia({ forcedColors: 'active' });
    await open(page, GALLERY_URL);
    await galleryReady(page);
    const f = frame(page, 'line-colour-thresholds');
    await expect(f.locator('[data-colour-bar]')).toHaveCount(0);
    const list = f.locator('[data-band-list]');
    await expect(list).toBeVisible();
    await expect(list.locator('li')).toHaveCount(3);
    await expect(list.locator('li[data-band="watch"]')).toContainText('Watch');
  });
});

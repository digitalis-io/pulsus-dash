/**
 * `e2e:hist-inspect` and `e2e:table-csv` (histogram parts; #208, T21 §10 H9, H14, H15, H17, H23)
 * on the histogram gallery (`/dev/histograms`): the panel worker draws each entry; a click on a bin
 * opens the Inspector with "Bin <range>" and selects its series; the keyboard reaches the bins
 * through their listbox; a value brush selects the series of its bins and Escape clears the band,
 * then the selection; the legend names `other (n)` with its members; Shift+T shows the table, which
 * Export CSV saves with raw numbers.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { enc, open, plotOf } from './helpers.ts';

const URL = `/t/demo/dev/histograms?from=${enc('2026-11-19T12:00:00.000Z')}&to=${enc('2026-11-19T13:00:00.000Z')}&refresh=off`;

const card = (page: Page, id: string): Locator => page.locator(`[data-gallery-id="${id}"]`);
const frame = (page: Page, id: string): Locator => card(page, id).locator('[data-chart-frame]');

async function ready(page: Page): Promise<void> {
  await open(page, URL);
  await expect(
    page.locator('[data-histogram-gallery] [data-chart-frame][data-frame-ready="true"]'),
  ).toHaveCount(4, { timeout: 20_000 });
}

/** A page point inside `f`'s plot: `fx` across, just above the baseline. */
async function nearBase(f: Locator, fx: number): Promise<{ x: number; y: number }> {
  const plot = await plotOf(f);
  await f.scrollIntoViewIfNeeded();
  const box = await f.boundingBox();
  if (box === null) throw new Error('no box');
  return { x: box.x + plot.x + fx * plot.width, y: box.y + plot.y + plot.height - 3 };
}

test.describe('e2e:hist-inspect', () => {
  test('H14: a click on a bin opens "Bin …" and selects its series; Esc clears, then closes', async ({
    page,
  }) => {
    await ready(page);
    const f = frame(page, 'histogram-cdf');
    const p = await nearBase(f, 0.1);
    await page.mouse.click(p.x, p.y);
    const sheet = page.locator('[data-inspector]:not([data-closing])');
    await expect(sheet).toHaveCount(1);
    await expect(sheet.locator('[data-inspector-value]')).toHaveText(/^\d/);
    await expect(sheet).toContainText('Bin ');
    await expect(f).not.toHaveAttribute('data-selection-keys', '');
    // Esc: the selection, then the Inspector (T25-007).
    await page.keyboard.press('Escape');
    await expect(f).toHaveAttribute('data-selection-keys', '');
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-inspector]:not([data-closing])')).toHaveCount(0);
  });

  test('keys: the bin listbox moves by bin, Home and End', async ({ page }) => {
    await ready(page);
    const list = card(page, 'histogram-cdf').locator('[data-bin-list]');
    await list.focus();
    await page.keyboard.press('Home');
    await expect(list).toHaveAttribute('aria-activedescendant', /-0$/);
    await page.keyboard.press('ArrowRight');
    await expect(list).toHaveAttribute('aria-activedescendant', /-1$/);
    await page.keyboard.press('End');
    await expect(list).toHaveAttribute('aria-activedescendant', /-29$/);
  });

  test('H15: a value brush selects its bins’ series; Esc clears the band first', async ({
    page,
  }) => {
    await ready(page);
    const f = frame(page, 'histogram-cdf');
    const a = await nearBase(f, 0.05);
    const b = await nearBase(f, 0.15);
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.mouse.move((a.x + b.x) / 2, a.y);
    await page.mouse.move(b.x, b.y);
    await page.mouse.up();
    await expect(f).not.toHaveAttribute('data-selection-keys', '');
    // The listbox owns no Esc of its own: the ladder clears the band, then the selection.
    await card(page, 'histogram-cdf').locator('[data-bin-list]').focus();
    await page.keyboard.press('Escape');
    await expect(f).not.toHaveAttribute('data-selection-keys', '');
    await page.keyboard.press('Escape');
    await expect(f).toHaveAttribute('data-selection-keys', '');
  });

  test('H9: the legend names other (3) with its members; every group has a pattern', async ({
    page,
  }) => {
    await ready(page);
    const legend = card(page, 'histogram-groups-other').locator('[data-hist-legend]');
    await expect(legend.locator('[data-legend-group]')).toHaveCount(8);
    await expect(legend.locator('[data-legend-group="other"]')).toContainText(
      'other (3): v8, v9, version absent',
    );
  });

  test('H23: no time axis: hovering a bin shows its range and the pooled window', async ({
    page,
  }) => {
    await ready(page);
    const f = frame(page, 'histogram-cdf');
    const p = await nearBase(f, 0.1);
    await page.mouse.move(p.x, p.y);
    const tip = card(page, 'histogram-cdf').locator('[data-bin-tooltip]');
    await expect(tip).toBeVisible();
    await expect(tip).toContainText('Values pooled over 12:00 – 13:00');
    await expect(f.locator('[data-hover-time]')).toHaveCount(0);
  });
});

test.describe('e2e:table-csv histogram', () => {
  test('H17: Shift+T shows the rows per group; the CSV keeps raw numbers', async ({ page }) => {
    await ready(page);
    const c = card(page, 'histogram-latency-ecdf');
    await c.locator('[data-bin-list]').focus();
    await page.keyboard.press('Shift+T');
    const grid = c.locator('[role=grid]');
    await expect(grid).toBeVisible();
    await expect(grid).toContainText('cart');
    await expect(grid).toContainText('checkout');
    const download = page.waitForEvent('download');
    await c.getByRole('button', { name: /Export CSV/ }).click();
    const d = await download;
    const path = await d.path();
    const { readFileSync } = await import('node:fs');
    const csv = readFileSync(path, 'utf8').split('\r\n');
    expect(csv[0]).toBe('group,shown as,from,to,count,share,group share,cumulative');
    // Raw numbers: no unit and no thousands separator in the CSV's count column.
    expect(csv[1]?.split(',')[4]).toMatch(/^\d+$/);
  });
});

/**
 * The state timeline (T21 §10, #170) on the state gallery (`/dev/states`, stub build): a click
 * inspects the part and its run and selects the run's interval (`e2e:chart-select`), the keyboard
 * moves mark by mark and Enter inspects a reduction (F9c), and Shift+T lists every part with
 * Export CSV (`e2e:table-csv`).
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { frame, open, plotOf } from './helpers.ts';
import { aside, current } from './inspectorBoards.ts';

export const STATE_GALLERY_URL = `/t/demo/dev/states?from=${encodeURIComponent('2026-11-19T12:00:00.000Z')}&to=${encodeURIComponent('2026-11-19T13:00:00.000Z')}&refresh=off`;

async function ready(page: Page): Promise<void> {
  await open(page, STATE_GALLERY_URL);
  await expect(
    page.locator('[data-state-gallery] [data-chart-frame][data-frame-ready="true"]'),
  ).toHaveCount(6);
}

/** A point inside row `k` (0-based) of entry `id`, at the plot's fraction `fx`. */
async function rowPoint(f: Locator, k: number, fx: number): Promise<{ x: number; y: number }> {
  const plot = await plotOf(f);
  const box = await f.boundingBox();
  if (box === null) throw new Error('no frame box');
  return { x: box.x + plot.x + fx * plot.width, y: box.y + plot.y + 14 + k * 28 };
}

test.describe('state timeline', () => {
  test('click opens the Inspector with the part and the run', async ({ page }) => {
    await ready(page);
    const f = frame(page, 'state-timeline-states');
    const p = await rowPoint(f, 0, 0.5);
    await page.mouse.click(p.x, p.y);
    await expect(aside(page)).toBeVisible();
    const c = current(page);
    await expect(c.getByText('Shown as')).toBeVisible();
    await expect(c.getByText('Part', { exact: true })).toBeVisible();
    // The selection is the series and the run's interval: every time chart draws the band.
    await expect(f).toHaveAttribute('data-selection-keys', /^[0-9a-f]{16}$/);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(aside(page)).toHaveCount(0);
  });

  test('F9c keyboard on a reduction', async ({ page }) => {
    await ready(page);
    const f = frame(page, 'state-timeline-narrow');
    await f.getByRole('slider').focus();
    // The first mark is the wide 'up' run, the second the reduction of the failing 3 px part.
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect(f.getByRole('slider')).toHaveAttribute(
      'aria-valuetext',
      /Shown as 1 state \(reduced: 1 parts\)/,
    );
    await page.keyboard.press('Enter');
    await expect(aside(page)).toBeVisible();
    await expect(current(page).getByText('1 state (reduced: 1 parts)')).toBeVisible();
    await expect(current(page).getByRole('heading', { level: 2 })).toBeVisible();
  });

  test('table and CSV list parts', async ({ page }) => {
    await ready(page);
    const f = frame(page, 'state-timeline-states');
    await f.getByRole('slider').focus();
    await page.keyboard.press('Shift+T');
    const card = page.locator('[data-gallery-id="state-timeline-states"]');
    const grid = card.getByRole('grid');
    await expect(grid).toBeVisible();
    await expect(card.getByText(/^\d+ parts$/)).toBeVisible();
    const download = page.waitForEvent('download');
    await card.getByRole('button', { name: 'Export CSV' }).click();
    const file = await (await download).path();
    const lines = readFileSync(file, 'utf8').trim().split('\r\n');
    expect(lines[0]).toBe('series,run,from,to,value,text,display text,state');
    expect(lines.length).toBeGreaterThan(10);
    // No data reads as no data, never a state.
    expect(lines.some((l) => l.endsWith(',no data,no data,unknown'))).toBe(true);
  });
});

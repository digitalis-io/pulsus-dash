/**
 * e2e:workspace-3d (owner decision 2026-11-30; T27 §4.3): a line chart's 3D button opens the 3D
 * workspace, a modal whose chart morphs to 3D; the pointer over a lane shows the chart tooltip
 * with its row emphasised and nothing over the empty floor; the arrow keys step it; Esc morphs
 * back to 2D, closes the modal and returns focus to the 3D button. The panel stays 2D. On a board
 * the button is the panel header's View in 3D tool (owner request 2026-11-30): shown on hover, first
 * of the tools, and the modal zooms from the panel.
 */
import { expect, test } from '@playwright/test';
import { TIERS, leg, tierOf } from './engine.ts';
import { open } from './helpers.ts';
import { SET_3D, button3d, chart, entry } from './view3d.ts';

const ID = 'line-multi';

test.describe('e2e:workspace-3d (engine)', () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
  test.beforeEach(({}, info) => {
    test.skip(TIERS[info.project.name] === undefined, 'engine projects only');
  });

  test('e2e:workspace-3d: open, morph, hover, keys, Esc reverses and closes', async ({
    page,
  }, info) => {
    await leg(info, async () => {
      await open(page, `${SET_3D}&workspace=1${tierOf(info).query}`);
      await expect(chart(page, ID)).toHaveAttribute('data-view3d', '2d');
      const button = button3d(page, ID);
      await expect(button).toBeEnabled();
      await button.click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      const ws = dialog.locator('[data-frame-id]');
      // The workspace's frame boots and draws first (a second engine frame on the software
      // rasteriser can take seconds), then morphs.
      await expect(ws).toHaveAttribute('data-frame-ready', 'true', { timeout: 20_000 });
      await expect(ws).toHaveAttribute('data-view3d', '3d', { timeout: 5_000 });
      await expect(ws).toHaveAttribute('data-view-p', '1', { timeout: 5_000 });
      // The panel never left 2D.
      await expect(chart(page, ID)).toHaveAttribute('data-view3d', '2d');
      // The look toggle.
      await dialog.getByRole('radio', { name: 'Perspective' }).click();
      await expect(dialog.locator('[data-view3d-look]')).toHaveAttribute(
        'data-view3d-look',
        'perspective',
      );
      await dialog.getByRole('radio', { name: 'Waterfall' }).click();
      // Hover: scan the plot's middle row for a lane; the tooltip shows on one.
      const box = await ws.locator('canvas:not([data-retired])').boundingBox();
      if (box === null) throw new Error('no canvas');
      const tip = dialog.locator('[data-chart-tooltip]');
      let shown = false;
      for (let k = 0; k < 90 && !shown; k++) {
        await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * (0.05 + 0.01 * k));
        shown = await tip.isVisible().catch(() => false);
        if (!shown) await page.waitForTimeout(120);
      }
      expect(shown).toBe(true);
      // The keyboard steps the time and shows the tooltip.
      await ws.getByRole('slider').focus();
      await page.keyboard.press('ArrowRight');
      await expect(tip).toBeVisible();
      // Esc: back to 2D, then the modal closes and focus returns.
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0, { timeout: 3_000 });
      await expect(button).toBeFocused();
      await expect(entry(page, ID)).toBeVisible();
    });
  });
});

test.describe('e2e:workspace-3d board header (engine)', () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== 'lavapipe', 'one engine leg (lavapipe)');
  });

  test('e2e:workspace-3d: the panel header tool opens it; Esc returns focus to the tool', async ({
    page,
  }, info) => {
    await open(page, `/t/demo/board/b-1?refresh=off${tierOf(info).query}`);
    const panel = page.locator('[data-panel-id="p-1"]');
    const frame = panel.locator('[data-chart-frame]');
    await expect(frame).toHaveAttribute('data-frame-ready', 'true', { timeout: 20_000 });
    // No key over the plot: the button is the header's.
    await expect(frame.locator('[data-view3d-button]')).toHaveCount(0);
    await panel.hover();
    const tool = panel.getByRole('button', { name: 'View in 3D: Request rate' });
    await expect(tool).toBeVisible();
    await expect(tool).toBeEnabled();
    // First of the tools, before Open in Explore.
    const order = await tool.evaluate((b) =>
      Array.from(b.parentElement?.parentElement?.children ?? []).map(
        (c) =>
          c.getAttribute('aria-label') ??
          c.querySelector('[aria-label]')?.getAttribute('aria-label'),
      ),
    );
    expect(order.slice(0, 2)).toEqual([
      'View in 3D: Request rate',
      'Open in Explore: Request rate',
    ]);
    await tool.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const ws = dialog.locator('[data-frame-id]');
    await expect(ws).toHaveAttribute('data-frame-ready', 'true', { timeout: 20_000 });
    await expect(ws).toHaveAttribute('data-view3d', '3d', { timeout: 5_000 });
    await ws.getByRole('slider').focus();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0, { timeout: 3_000 });
    await expect(tool).toBeFocused();
  });

  test('e2e:workspace-3d: a stat panel has no View in 3D tool', async ({ page }) => {
    await open(page, '/t/demo/board/b-1');
    const stat = page.locator('[data-panel-id="p-2"]');
    await expect(stat.locator('[data-chart-frame]')).toHaveCount(1);
    await stat.hover();
    await expect(stat.locator('[data-view3d-button]')).toHaveCount(0);
  });
});

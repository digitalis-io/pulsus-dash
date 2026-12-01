/**
 * e2e:workspace-3d close (owner bug 2026-12-01): the 3D workspace's Close always closes, within the
 * morph back to 2D and the modal's exit, from a board panel (whose header re-renders on every 3D
 * state the chart reports): right after it opens (mid-morph), right after an orbit drag, with Esc
 * in the middle of a drag, while a lane is hovered (the tooltip shown; nothing covers the button),
 * and ten times in a row.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { tierOf } from './engine.ts';
import { open } from './helpers.ts';

/** The morph back (300 ms), the modal's exit and a slow software rasteriser's frames. */
const CLOSES_WITHIN = 3_000;

async function openWorkspace(page: Page, tool: Locator, panel: Locator): Promise<Locator> {
  await panel.hover();
  await tool.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

async function in3d(dialog: Locator): Promise<Locator> {
  const ws = dialog.locator('[data-frame-id]');
  await expect(ws).toHaveAttribute('data-frame-ready', 'true', { timeout: 20_000 });
  await expect(ws).toHaveAttribute('data-view-p', '1', { timeout: 5_000 });
  return ws;
}

async function closeWithButton(page: Page, dialog: Locator): Promise<void> {
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toHaveCount(0, { timeout: CLOSES_WITHIN });
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

test.describe('e2e:workspace-3d close (engine)', () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== 'lavapipe', 'one engine leg (lavapipe)');
  });

  const board = async (page: Page, info: Parameters<typeof tierOf>[0]) => {
    await open(page, `/t/demo/board/b-1?refresh=off${tierOf(info).query}`);
    const panel = page.locator('[data-panel-id="p-1"]');
    await expect(panel.locator('[data-chart-frame]')).toHaveAttribute('data-frame-ready', 'true', {
      timeout: 20_000,
    });
    const tool = panel.getByRole('button', { name: 'View in 3D: Request rate' });
    return { panel, tool };
  };

  test('e2e:workspace-3d close: right after it opens, mid-morph', async ({ page }, info) => {
    const { panel, tool } = await board(page, info);
    const dialog = await openWorkspace(page, tool, panel);
    // At once: the chart is still booting or morphing in.
    await closeWithButton(page, dialog);
  });

  test('e2e:workspace-3d close: right after an orbit drag, and with Esc mid-drag', async ({
    page,
  }, info) => {
    const { panel, tool } = await board(page, info);
    for (const how of ['after', 'during'] as const) {
      const dialog = await openWorkspace(page, tool, panel);
      const ws = await in3d(dialog);
      await dialog.getByRole('radio', { name: 'Perspective' }).click();
      await expect(ws).toHaveAttribute('data-view3d-style', 'perspective');
      const box = await ws.locator('canvas:not([data-retired])').boundingBox();
      if (box === null) throw new Error('no canvas');
      const c = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      await page.mouse.move(c.x, c.y);
      await page.mouse.down();
      for (let k = 1; k <= 8; k++) await page.mouse.move(c.x + 25 * k, c.y - 6 * k);
      if (how === 'after') {
        await page.mouse.up();
        await closeWithButton(page, dialog);
      } else {
        // The orbit still holds the pointer: Esc closes all the same.
        await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0, { timeout: CLOSES_WITHIN });
        await page.mouse.up();
      }
    }
  });

  test('e2e:workspace-3d close: while a lane is hovered, nothing covers the button', async ({
    page,
  }, info) => {
    const { panel, tool } = await board(page, info);
    const dialog = await openWorkspace(page, tool, panel);
    const ws = await in3d(dialog);
    const box = await ws.locator('canvas:not([data-retired])').boundingBox();
    if (box === null) throw new Error('no canvas');
    const tip = page.locator('[data-chart-tooltip]').filter({ visible: true });
    let found = false;
    for (let k = 0; k < 90 && !found; k++) {
      await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * (0.05 + 0.01 * k));
      if (await tip.isVisible().catch(() => false)) found = true;
      else await page.waitForTimeout(120);
    }
    if (!found) throw new Error('no lane under the pointer');
    const close = dialog.getByRole('button', { name: 'Close' });
    const b = await close.boundingBox();
    if (b === null) throw new Error('no Close button');
    // The button is what the pointer would hit at its centre (no label layer, tooltip or colour
    // bar over it).
    const hit = await page.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.textContent ?? null,
      { x: b.x + b.width / 2, y: b.y + b.height / 2 },
    );
    expect(hit).toBe('Close');
    await closeWithButton(page, dialog);
  });

  test('e2e:workspace-3d close: ten times in a row', async ({ page }, info) => {
    const { panel, tool } = await board(page, info);
    for (let k = 0; k < 10; k++) {
      const dialog = await openWorkspace(page, tool, panel);
      // Alternately at once (mid-morph) and once in 3D.
      if (k % 2 === 1) await in3d(dialog);
      await closeWithButton(page, dialog);
    }
  });
});

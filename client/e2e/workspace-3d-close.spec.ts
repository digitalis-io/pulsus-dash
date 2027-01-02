/**
 * e2e:workspace-3d close (owner bug and decision 2026-12-01): the 3D workspace's Close never waits
 * on the engine. The modal begins to go in the press's own frame and is gone with its shrink
 * (`motion.zoom-close`): within 300 ms of the press, well under 50 ms under reduced motion, while
 * the chart stops drawing at once and is torn down after.
 * From a board panel (whose header re-renders on every 3D state the chart reports): right after it
 * opens (mid-morph), right after an orbit drag, with Esc in the middle of a drag, while a lane is
 * hovered (nothing covers the button), and ten times in a row; at device scale factors 1.25 and 1.5
 * with mouse, touch and pen pointers; and the timing gate on the 2,000-lane fleet at 1.5 with its
 * glow, in full and reduced motion. The console names each close and its times.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { tierOf } from './engine.ts';
import { open } from './helpers.ts';
import { SET_3D, button3d } from './view3d.ts';

/** The modal is gone within this many ms of the press (its 200 ms shrink and a few frames). */
const GONE_MS = 300;
/**
 * What the modal does whatever the host's pace (a press can take 60 ms to handle, and four times that
 * on a busy one): it is on its way out by the second frame after the press, and gone this many ms
 * after that frame (its shrink and a few frames).
 */
const SHRINK_MS = 250;
/** Under reduced motion: a cut. */
const GONE_REDUCED_MS = 50;

type Info = Parameters<typeof tierOf>[0];

async function board(page: Page, info: Info): Promise<{ panel: Locator; tool: Locator }> {
  await open(page, `/t/demo/board/b-1?refresh=off${tierOf(info).query}`);
  const panel = page.locator('[data-panel-id="p-1"]');
  await expect(panel.locator('[data-chart-frame]')).toHaveAttribute('data-frame-ready', 'true', {
    timeout: 20_000,
  });
  const tool = panel.getByRole('button', { name: 'View in 3D: Request rate' });
  return { panel, tool };
}

async function openWorkspace(page: Page, tool: Locator, panel: Locator): Promise<Locator> {
  await panel.hover();
  await tool.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

async function in3d(dialog: Locator, timeout = 20_000): Promise<Locator> {
  const ws = dialog.locator('[data-frame-id]');
  await expect(ws).toHaveAttribute('data-frame-ready', 'true', { timeout });
  await expect(ws).toHaveAttribute('data-view-p', '1', { timeout });
  return ws;
}

interface Close {
  at: number | null;
  frames: number;
  going: number | null;
  gone: number | null;
}

/**
 * Stamps the next close's press (the Close button's pointerup, whatever the pointer, or Esc), the
 * first frame that has the modal going, with its number after the press, and the moment no dialog is
 * left in the page, all on the page's clock.
 */
async function armClose(page: Page): Promise<void> {
  await page.evaluate(() => {
    const t: Close = { at: null, frames: 0, going: null, gone: null };
    (window as unknown as { __close3d: Close }).__close3d = t;
    const frame = (): void => {
      t.frames++;
      const modal = document.querySelector('[role="dialog"]');
      if (modal === null || modal.closest('[data-exiting]') !== null) t.going = performance.now();
      else requestAnimationFrame(frame);
    };
    const press = (e: Event): void => {
      if (t.at !== null) return;
      const isEsc = e instanceof KeyboardEvent && e.key === 'Escape';
      const b = e.target instanceof Element ? e.target.closest('button') : null;
      if (!isEsc && b?.textContent !== 'Close') return;
      t.at = performance.now();
      requestAnimationFrame(frame);
    };
    window.addEventListener('pointerup', press, true);
    window.addEventListener('keydown', press, true);
    const mo = new MutationObserver(() => {
      if (t.at !== null && document.querySelector('[role="dialog"]') === null) {
        t.gone = performance.now();
        mo.disconnect();
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });
  });
}

/** The close, in ms from the press, once the dialog is gone. */
async function closed(page: Page): Promise<{ frames: number; going: number; gone: number }> {
  const read = () =>
    page.evaluate(() => {
      const t = (window as unknown as { __close3d?: Close }).__close3d;
      if (t?.at == null || t.going === null || t.gone === null) return null;
      return { frames: t.frames, going: t.going - t.at, gone: t.gone - t.at };
    });
  await expect.poll(read, { timeout: 5_000 }).not.toBeNull();
  const c = await read();
  if (c === null) throw new Error('not closed');
  return c;
}

/** Nothing of the engine was waited for: neither before the modal began to go nor while it went. */
async function closesAtOnce(page: Page): Promise<void> {
  const c = await closed(page);
  expect(c.frames, 'frames from the press until the modal goes').toBeLessThanOrEqual(2);
  expect(c.going, 'ms from the press until the modal goes').toBeLessThan(GONE_MS);
  expect(c.gone - c.going, 'ms that the modal takes to go').toBeLessThan(SHRINK_MS);
}

async function closeWithButton(page: Page, dialog: Locator): Promise<void> {
  await armClose(page);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await closesAtOnce(page);
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

async function canvasCentre(ws: Locator): Promise<{ x: number; y: number }> {
  const box = await ws.locator('canvas:not([data-retired])').boundingBox();
  if (box === null) throw new Error('no canvas');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test.describe('e2e:workspace-3d close (engine)', () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== 'lavapipe', 'one engine leg (lavapipe)');
  });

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
      const c = await canvasCentre(ws);
      await page.mouse.move(c.x, c.y);
      await page.mouse.down();
      for (let k = 1; k <= 8; k++) await page.mouse.move(c.x + 25 * k, c.y - 6 * k);
      if (how === 'after') {
        await page.mouse.up();
        await closeWithButton(page, dialog);
      } else {
        // The orbit still holds the pointer: Esc closes all the same.
        await armClose(page);
        await page.keyboard.press('Escape');
        await closesAtOnce(page);
        await page.mouse.up();
      }
    }
  });

  test('e2e:workspace-3d close: right after a pan, and with Esc mid-pan', async ({
    page,
  }, info) => {
    const { panel, tool } = await board(page, info);
    for (const how of ['shift', 'right'] as const) {
      const dialog = await openWorkspace(page, tool, panel);
      const ws = await in3d(dialog);
      await dialog.getByRole('radio', { name: 'Perspective' }).click();
      await expect(ws).toHaveAttribute('data-view3d-style', 'perspective');
      const c = await canvasCentre(ws);
      const button = how === 'shift' ? 'left' : 'right';
      await page.mouse.move(c.x, c.y);
      if (how === 'shift') await page.keyboard.down('Shift');
      await page.mouse.down({ button });
      for (let k = 1; k <= 8; k++) await page.mouse.move(c.x + 20 * k, c.y + 8 * k);
      if (how === 'shift') {
        await page.mouse.up({ button });
        await page.keyboard.up('Shift');
        // The pointer is released at once: the button takes the very next press.
        await closeWithButton(page, dialog);
      } else {
        // The pan still holds the pointer: Esc closes all the same.
        await armClose(page);
        await page.keyboard.press('Escape');
        await closesAtOnce(page);
        await page.mouse.up({ button });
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
    // The button is what the pointer hits at its centre (no label layer, tooltip or colour bar).
    const hit = await page.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.textContent ?? null,
      { x: b.x + b.width / 2, y: b.y + b.height / 2 },
    );
    expect(hit).toBe('Close');
    await closeWithButton(page, dialog);
  });

  test('e2e:workspace-3d close: ten times in a row, each line in the console', async ({
    page,
  }, info) => {
    const lines: string[] = [];
    page.on('console', (m) => {
      if (m.text().startsWith('pulsus 3d: close')) lines.push(m.text());
    });
    const { panel, tool } = await board(page, info);
    for (let k = 0; k < 10; k++) {
      const dialog = await openWorkspace(page, tool, panel);
      // Alternately at once (mid-morph) and once in 3D.
      if (k % 2 === 1) await in3d(dialog);
      await closeWithButton(page, dialog);
    }
    await expect
      .poll(() => lines.filter((l) => l.startsWith('pulsus 3d: close teardown in')).length)
      .toBe(10);
    expect(lines.filter((l) => l === 'pulsus 3d: close button')).toHaveLength(10);
    expect(lines.filter((l) => /^pulsus 3d: close hidden in \d+ ms$/.test(l))).toHaveLength(10);
  });
});

for (const dsf of [1.25, 1.5]) {
  test.describe(`e2e:workspace-3d close at device scale ${String(dsf)} (engine)`, () => {
    test.use({ deviceScaleFactor: dsf, hasTouch: true });
    // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
    test.beforeEach(({}, info) => {
      test.skip(info.project.name !== 'lavapipe', 'one engine leg (lavapipe)');
    });

    test(`e2e:workspace-3d close: mouse, touch and pen at ${String(dsf)}`, async ({
      page,
    }, info) => {
      const { panel, tool } = await board(page, info);
      // Mouse.
      let dialog = await openWorkspace(page, tool, panel);
      await in3d(dialog);
      await closeWithButton(page, dialog);
      // Touch: a tap on the chart, then a tap on Close.
      dialog = await openWorkspace(page, tool, panel);
      let ws = await in3d(dialog);
      const c = await canvasCentre(ws);
      await page.touchscreen.tap(c.x, c.y);
      await armClose(page);
      await dialog.getByRole('button', { name: 'Close' }).tap();
      await closesAtOnce(page);
      // Pen: an orbit drag on the chart, then a press on Close (Chromium's pen input).
      dialog = await openWorkspace(page, tool, panel);
      ws = await in3d(dialog);
      await dialog.getByRole('radio', { name: 'Perspective' }).click();
      const cdp = await page.context().newCDPSession(page);
      const pen = async (
        type: 'mousePressed' | 'mouseMoved' | 'mouseReleased',
        x: number,
        y: number,
      ): Promise<void> => {
        await cdp.send('Input.dispatchMouseEvent', {
          type,
          x,
          y,
          button: 'left',
          buttons: type === 'mouseReleased' ? 0 : 1,
          clickCount: 1,
          pointerType: 'pen',
        });
      };
      const p = await canvasCentre(ws);
      await pen('mousePressed', p.x, p.y);
      for (let k = 1; k <= 6; k++) await pen('mouseMoved', p.x + 20 * k, p.y);
      await pen('mouseReleased', p.x + 120, p.y);
      const b = await dialog.getByRole('button', { name: 'Close' }).boundingBox();
      if (b === null) throw new Error('no Close button');
      await armClose(page);
      await pen('mouseMoved', b.x + b.width / 2, b.y + b.height / 2);
      await pen('mousePressed', b.x + b.width / 2, b.y + b.height / 2);
      await pen('mouseReleased', b.x + b.width / 2, b.y + b.height / 2);
      await closesAtOnce(page);
      await cdp.detach();
    });
  });
}

test.describe('e2e:workspace-3d close timing gate (engine)', () => {
  // The 2,000-lane fleet with its glow, at device scale 1.5 (owner decision 2026-12-01).
  test.use({ deviceScaleFactor: 1.5 });
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== 'lavapipe', 'one engine leg (lavapipe)');
  });

  for (const motion of ['full', 'reduced'] as const) {
    test(`e2e:workspace-3d close: the fleet's modal goes in time (${motion} motion)`, async ({
      page,
    }, info) => {
      test.setTimeout(120_000);
      if (motion === 'reduced') await page.emulateMedia({ reducedMotion: 'reduce' });
      await open(page, `${SET_3D}&workspace=1${tierOf(info).query}`);
      const button = button3d(page, 'line-2000');
      await expect(button).toBeEnabled({ timeout: 30_000 });
      await button.click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await in3d(dialog, 60_000);
      await armClose(page);
      await dialog.getByRole('button', { name: 'Close' }).click();
      const { gone } = await closed(page);
      expect(gone).toBeLessThan(motion === 'full' ? GONE_MS : GONE_REDUCED_MS);
    });
  }
});

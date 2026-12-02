/**
 * e2e:workspace-3d pan (owner request 2026-12-01; T27 §4.3): in the 3D workspace's Perspective
 * look, Shift + drag and a right drag pan the view (the camera and its target together) without
 * changing the orbit angles or the distance, and without uploading the data again; the cursor
 * shows `move` while panning; the browser's context menu stays off the canvas; a double-click
 * resets the pan with the pose. The Waterfall look's camera stays fixed: a Shift + drag there
 * changes nothing and shows "View is fixed in Waterfall" for 1 s. The camera is read through the
 * probe build's hooks (`window.__dashTest.view`), on lavapipe.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { open } from './helpers.ts';
import { SET_3D, button3d, type TestHooks, type ViewRecord } from './view3d.ts';

const ID = 'line-multi';

async function workspace(page: Page): Promise<{ dialog: Locator; ws: Locator; frame: string }> {
  await open(page, `${SET_3D}&workspace=1&engine=wasm&mode=t2`);
  await page.waitForFunction(() => '__dashTest' in window);
  await button3d(page, ID).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  const ws = dialog.locator('[data-frame-id]');
  await expect(ws).toHaveAttribute('data-frame-ready', 'true', { timeout: 20_000 });
  await expect(ws).toHaveAttribute('data-view-p', '1', { timeout: 5_000 });
  const frame = await ws.getAttribute('data-frame-id');
  if (frame === null) throw new Error('no frame id');
  return { dialog, ws, frame };
}

function view(page: Page, frame: string): Promise<ViewRecord | null> {
  return page.evaluate(
    (f) => (window as unknown as { __dashTest: TestHooks }).__dashTest.view(f),
    frame,
  );
}

async function pose(page: Page, frame: string): Promise<ViewRecord['pose']> {
  const r = await view(page, frame);
  if (r === null) throw new Error('no View record');
  return r.pose;
}

async function settledPose(page: Page, frame: string, kind: string): Promise<ViewRecord['pose']> {
  await expect.poll(async () => (await view(page, frame))?.pose.projection.kind).toBe(kind);
  return pose(page, frame);
}

async function centre(ws: Locator): Promise<{ x: number; y: number }> {
  const box = await ws.locator('canvas:not([data-retired])').boundingBox();
  if (box === null) throw new Error('no canvas');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** A drag from the canvas's centre by (dx, dy) in steps; `cursor` read mid-drag. */
async function drag(
  page: Page,
  ws: Locator,
  dx: number,
  dy: number,
  button: 'left' | 'right' = 'left',
): Promise<string> {
  const c = await centre(ws);
  await page.mouse.move(c.x, c.y);
  await page.mouse.down({ button });
  for (let k = 1; k <= 6; k++) await page.mouse.move(c.x + (dx * k) / 6, c.y + (dy * k) / 6);
  const cursor = await ws
    .locator('canvas:not([data-retired])')
    .evaluate((el) => getComputedStyle(el).cursor);
  await page.mouse.up({ button });
  return cursor;
}

function expectSameAngles(a: ViewRecord['pose'], b: ViewRecord['pose']): void {
  expect(a.yaw).toBe(b.yaw);
  expect(a.pitch).toBe(b.pitch);
  expect(a.distance).toBe(b.distance);
  expect(a.projection).toEqual(b.projection);
}

test.describe('e2e:workspace-3d pan (hooks)', () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== 'probe', 'the probe build');
  });

  test('e2e:workspace-3d pan: Shift + drag and a right drag pan; double-click resets', async ({
    page,
  }) => {
    const { dialog, ws, frame } = await workspace(page);
    await dialog.getByRole('radio', { name: 'Perspective' }).click();
    await expect(ws).toHaveAttribute('data-view3d-style', 'perspective');
    const home = await settledPose(page, frame, 'upright');
    // The value-upload counters (as colour-by-3d and bench:morph-3d count them).
    const counters = async (): Promise<number[]> => {
      const c = await page.evaluate(
        (f) => (window as unknown as { __dashTest: TestHooks }).__dashTest.counters(f),
        frame,
      );
      return [c.valueEncodes, c.rangesBuilds, c.valueSlices];
    };
    const uploads = await counters();

    // Shift + drag: the scene moves, the angles and distance stay.
    await page.keyboard.down('Shift');
    const cursor = await drag(page, ws, 120, 40);
    await page.keyboard.up('Shift');
    expect(cursor).toBe('move');
    await expect.poll(async () => (await pose(page, frame)).target).not.toEqual(home.target);
    const shifted = await pose(page, frame);
    expectSameAngles(shifted, home);

    // A right drag pans too, and the context menu stays off the canvas.
    await page.evaluate(() => {
      const w = window as unknown as { __menu?: boolean[] };
      w.__menu = [];
      document.addEventListener('contextmenu', (e) => w.__menu?.push(e.defaultPrevented));
    });
    await drag(page, ws, -80, 60, 'right');
    await expect.poll(async () => (await pose(page, frame)).target).not.toEqual(shifted.target);
    expectSameAngles(await pose(page, frame), home);
    const menus = await page.evaluate(() => (window as unknown as { __menu?: boolean[] }).__menu);
    expect(menus?.every((prevented) => prevented)).toBe(true);

    // No data went up again: a pan is a View record only.
    expect(await counters()).toEqual(uploads);

    // Double-click: the pose, pan included, is the look's default again.
    const c = await centre(ws);
    await page.mouse.dblclick(c.x, c.y);
    await expect.poll(async () => pose(page, frame)).toEqual(home);
  });

  test('e2e:workspace-3d pan: the Waterfall ignores a pan and says the view is fixed', async ({
    page,
  }) => {
    const { dialog, ws, frame } = await workspace(page);
    // The look it opens in goes by the lane count: choose the Waterfall.
    await dialog.getByRole('radio', { name: 'Waterfall' }).click();
    await expect(ws).toHaveAttribute('data-view3d-style', 'waterfall');
    const fixed = await settledPose(page, frame, 'oblique');
    await page.keyboard.down('Shift');
    await drag(page, ws, 120, 40);
    await page.keyboard.up('Shift');
    const hint = dialog.locator('[data-view-fixed-hint]');
    await expect(hint).toHaveAttribute('data-visible', 'true');
    await expect(hint).toHaveText('View is fixed in Waterfall');
    await drag(page, ws, -60, 30, 'right');
    expect(await pose(page, frame)).toEqual(fixed);
    // Gone after its second.
    await expect(hint).toHaveAttribute('data-visible', 'false', { timeout: 2_500 });
  });
});

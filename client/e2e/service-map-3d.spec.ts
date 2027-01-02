/**
 * `e2e:landscape` (ADR-0100, T23-047): the map of calls standing, on the engine: it stands up out of the 2D picture, a press and a
 * hand, what was chosen stays, back again, and the next visit stands at once. In the engine's suite.
 */
import { expect, test, type Page } from '@playwright/test';
import { leg, tierOf } from './engine.ts';
import { searchOf, waitReady } from './helpers.ts';

const PAGE =
  '/t/demo/query/traceql/map?from=2026-11-18T13:35:00.000Z&to=2026-11-18T14:35:00.000Z&refresh=off';
const scene = (page: Page) => page.locator('[data-box-scene]');
const side = (page: Page) => page.getByRole('complementary', { name: 'On the map' });

/** Not `open`: its fixed clock holds the engine's frames. The address asks for the engine: the server's build has Canvas 2D. */
async function goTo(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await waitReady(page, url);
}
const stands = (page: Page) =>
  expect(scene(page)).toHaveAttribute('data-box-scene', 'shown', { timeout: 30_000 });

test('e2e:landscape stands up, is pressed and turned, and lies down with what was chosen', async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  await leg(info, async () => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await goTo(page, `${PAGE}${tierOf(info).query}`);
    await page.getByRole('radio', { name: '3D' }).click();
    await stands(page);
    await page.waitForTimeout(1_000);
    const name = scene(page).locator('canvas[data-engine] ~ div > span', { hasText: /^fraud/ });
    await expect(name).toBeVisible();
    const b = await name.boundingBox();
    if (b === null) throw new Error('no name');
    // The box stands under its name.
    await page.mouse.click(b.x + b.width / 2, b.y + b.height + 10);
    await expect(side(page).getByRole('heading', { name: 'made-up-fraud' })).toBeVisible();
    await page.mouse.move(b.x + 200, b.y + 100);
    await page.mouse.down();
    await page.mouse.move(b.x + 320, b.y + 110, { steps: 6 });
    await page.mouse.up();
    await expect
      .poll(async () => Math.abs(((await name.boundingBox())?.x ?? b.x) - b.x))
      .toBeGreaterThan(20);
    expect(searchOf(page)).toMatchObject({ view: '3d', focus: '"made-up-fraud"' });
    await page.getByRole('radio', { name: '2D' }).click();
    await expect(scene(page)).toHaveAttribute('data-box-scene', 'flat', { timeout: 15_000 });
    await expect(page.locator('[data-box$="made-up-fraud"]')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await page.getByRole('radio', { name: '3D' }).click();
    await stands(page);
    await goTo(page, `${PAGE}${tierOf(info).query}`);
    await stands(page);
    expect(errors).toEqual([]);
  });
});

test('e2e:landscape the key under the map is in sight below the line about the engine', async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  await leg(info, async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await goTo(page, `${PAGE}&view=3d&engine=wasm&mode=st`);
    await stands(page);
    const line = await page.locator('[data-engine-mode-banner]').boundingBox();
    const key = await page
      .getByRole('list')
      .filter({ hasText: 'Each floor is one call further' })
      .last()
      .boundingBox();
    if (line === null || key === null) throw new Error('not there');
    expect(key.y + key.height).toBeLessThanOrEqual(900);
    expect(key.y + key.height).toBeGreaterThan(900 - line.height);
  });
});

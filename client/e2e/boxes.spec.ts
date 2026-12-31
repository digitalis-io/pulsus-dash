/**
 * Scenes of boxes in the browser (ADR-0100), on the gallery's `?set=boxes`:
 *
 * - `golden:boxes`: the standing map and landscape, dark and light, against the native goldens
 *   (`engine/crates/dash-golden/goldens/boxes-*-stand-*.png`), on WebGL2 (gated) and on WebGPU;
 * - `e2e:boxes`: the Canvas 2D picture has every box where the native plan has it; the turn, the
 *   hand, a press and the way back; nothing is drawn at rest; without an engine 3D is off.
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { compareImages, leg, tierOf } from './engine.ts';
import { GALLERY_URL, waitReady } from './helpers.ts';
import { decodePng, type Rgba } from './png.ts';

const goldenOf = (name: string): string =>
  new URL(`../../engine/crates/dash-golden/goldens/boxes-${name}.png`, import.meta.url).pathname;
/** On WebGL2 the browser has the goldens' own rasteriser, on WebGPU another. */
const LIMIT = { own: 0.001, other: 0.01 };

const scene = (page: Page): Locator => page.locator('[data-box-scene]');
const to3d = (page: Page): Promise<void> => page.getByRole('radio', { name: '3D' }).click();

async function goTo(
  page: Page,
  id: string,
  query: string,
  theme = 'dark',
  still = '1',
): Promise<void> {
  await page.addInitScript((t) => {
    localStorage.setItem('pulsus-dash.theme', t);
  }, theme);
  // Not `open`: its fixed clock takes the page's performance marks away.
  const url = `${GALLERY_URL}&set=boxes&scene=${id}&still=${still}${query}`;
  await page.goto(url);
  await waitReady(page, url);
  await expect(scene(page)).toHaveAttribute('data-box-scene', 'flat');
  await page.evaluate(() => document.fonts.ready);
}

/** The scene without names, switch or anything else over the picture. */
async function shot(page: Page, path?: string): Promise<Rgba> {
  const box = scene(page);
  await box.scrollIntoViewIfNeeded();
  // Through the CSSOM: the page's policy takes no style element.
  await box.evaluate((host) => {
    const over = host.querySelectorAll('canvas ~ *');
    for (const el of [host.lastElementChild, ...over])
      if (el instanceof HTMLElement) el.style.visibility = 'hidden';
  });
  // Clipped to whole px: an element's own screenshot takes a row that is partly covered.
  const b = await box.boundingBox();
  if (b === null) throw new Error('no scene');
  const png = await page.screenshot({
    clip: {
      x: Math.round(b.x),
      y: Math.round(b.y),
      width: Math.round(b.width),
      height: Math.round(b.height),
    },
    ...(path === undefined ? {} : { path }),
  });
  return decodePng(png);
}

/** Counts what the engine puts on the canvas from now on. */
const countDraws = (page: Page): Promise<void> =>
  page.evaluate(() => {
    // Kept, or the browser may collect it.
    const w = window as unknown as { __draws: number; __watch: PerformanceObserver };
    w.__draws = 0;
    w.__watch = new PerformanceObserver((l) => {
      w.__draws += l.getEntries().filter((e) => e.name === 'chart-present').length;
    });
    w.__watch.observe({ entryTypes: ['mark'] });
  });
const draws = (page: Page): Promise<number> =>
  page.evaluate(() => (window as unknown as { __draws: number }).__draws);

test('golden:boxes standing, against the native renderer', async ({ browser }, info) => {
  test.setTimeout(180_000);
  await leg(info, async () => {
    const tier = tierOf(info);
    for (const id of ['map', 'landscape'])
      for (const theme of ['dark', 'light']) {
        // Without motion the turn is a cut, and the dashes stand where the goldens have them.
        const ctx = await browser.newContext({
          viewport: { width: 1440, height: 900 },
          reducedMotion: 'reduce',
        });
        const page = await ctx.newPage();
        await goTo(page, id, tier.query, theme);
        await to3d(page);
        await expect(scene(page)).toHaveAttribute('data-box-scene', 'shown', { timeout: 30_000 });
        await expect(scene(page).locator('canvas[data-engine]')).toHaveAttribute(
          'data-engine',
          tier.engine,
        );
        await page.waitForTimeout(500);
        const path = info.outputPath(`${id}-${theme}.png`);
        await shot(page, path);
        const r = compareImages(goldenOf(`${id}-stand-${theme}`), path, {
          max: tier.goldens ? LIMIT.own : LIMIT.other,
        });
        expect.soft(r.code, `${id} ${theme}: ${r.out}`).toBe(0);
        console.log(`golden:boxes ${tier.engine} ${id} ${theme}: ${r.out.trim()}`);
        await ctx.close();
      }
  });
});

test('e2e:boxes the 2D picture has every box where the plan has it', async ({ page }, info) => {
  await goTo(page, 'map', tierOf(info).query);
  const flat = await shot(page);
  const plan = decodePng(readFileSync(goldenOf('map-plan-dark')));
  expect([flat.w, flat.h]).toEqual([plan.w, plan.h]);
  const rows = JSON.parse(
    readFileSync(new URL('../../engine/fixtures/boxes.json', import.meta.url), 'utf8'),
  ) as { id: string; theme: string; spec: { span: number[] }; frame: { box: number[] } }[];
  const row = rows.find((r) => r.id === 'map' && r.theme === 'dark');
  const [x0 = 0, z0 = 0, x1 = 1, z1 = 1] = row?.spec.span ?? [];
  const ground = [23, 24, 28];
  const is = (i: Rgba, x: number, y: number): boolean => {
    const k = 4 * (Math.round(y) * i.w + Math.round(x));
    return ground.some((g, c) => Math.abs((i.px[k + c] ?? 0) - g) > 12);
  };
  const boxes = row?.frame.box ?? [];
  expect(boxes).toHaveLength(26 * 6);
  for (let b = 0; b < boxes.length; b += 6) {
    const [x = 0, z = 0, w = 0, d = 0] = boxes.slice(b, b + 4);
    const px = (v: number): number => ((v - x0) / (x1 - x0)) * flat.w;
    const pz = (v: number): number => ((v - z0) / (z1 - z0)) * flat.h;
    // Above and below, where no ribbon ends: a pixel and a half inside is the box in both, as much
    // outside is the same in both (the ground, or a ribbon that passes).
    const at = px(x + w * 0.3);
    for (const y of [pz(z) + 1.5, pz(z + d) - 2.5]) {
      expect(is(flat, at, y), `flat box ${String(b / 6)} at ${String(y)}`).toBe(true);
      expect(is(plan, at, y), `plan box ${String(b / 6)} at ${String(y)}`).toBe(true);
    }
    for (const y of [pz(z) - 2.5, pz(z + d) + 1.5])
      expect(is(flat, at, y), `beside box ${String(b / 6)} at ${String(y)}`).toBe(is(plan, at, y));
  }
});

test('e2e:boxes turns, moves by hand, picks, rests and turns back', async ({ page }, info) => {
  test.setTimeout(120_000);
  await leg(info, async () => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await goTo(page, 'map', tierOf(info).query);
    await countDraws(page);
    await scene(page).focus();
    await page.keyboard.press('t');
    await expect(scene(page)).toHaveAttribute('data-box-scene', 'shown', { timeout: 30_000 });
    const name = scene(page).getByText('catalogue-db', { exact: true });
    await expect(name).toBeVisible();
    await page.waitForTimeout(1_500);
    // At rest nothing is drawn.
    const n = await draws(page);
    expect(n).toBeGreaterThan(1);
    await page.waitForTimeout(700);
    expect(await draws(page)).toBe(n);
    // The box under its name.
    const said = page.locator('[data-box-said]');
    const middle = async (l: Locator): Promise<[number, number]> => {
      const b = await l.boundingBox();
      if (b === null) throw new Error('no box');
      return [b.x + b.width / 2, b.y + b.height / 2];
    };
    const [x, y] = await middle(name);
    await page.mouse.move(x, y);
    await expect(said).toContainText('Under the pointer: catalogue-db');
    await page.mouse.click(x, y);
    await expect(said).toContainText('Kept: catalogue-db');
    // What has nothing to do with it steps back.
    await expect(scene(page).getByText('events', { exact: true })).toHaveCSS('opacity', '0.35');
    // A drag turns: the name goes elsewhere, and nothing is pressed.
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 120, y + 10, { steps: 6 });
    await page.mouse.up();
    await expect.poll(async () => Math.abs((await middle(name))[0] - x)).toBeGreaterThan(20);
    await expect(said).toContainText('Kept: catalogue-db');
    // And back.
    await page.keyboard.press('t');
    await expect(scene(page)).toHaveAttribute('data-box-scene', 'flat', { timeout: 15_000 });
    await expect(scene(page).locator('[data-box-flat]')).toBeVisible();
    await expect(name).toBeHidden();
    expect(errors).toEqual([]);
  });
});

test('e2e:boxes with its dashes running it turns back into the same 2D picture', async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  await leg(info, async () => {
    await goTo(page, 'map', tierOf(info).query, 'dark', '0');
    const before = await shot(page);
    await countDraws(page);
    await scene(page).focus();
    await page.keyboard.press('t');
    await expect(scene(page)).toHaveAttribute('data-box-scene', 'shown', { timeout: 30_000 });
    await page.waitForTimeout(1_000);
    const n = await draws(page);
    await page.waitForTimeout(500);
    expect(await draws(page), 'the dashes run').toBeGreaterThan(n);
    await page.keyboard.press('t');
    await expect(scene(page)).toHaveAttribute('data-box-scene', 'flat', { timeout: 15_000 });
    // The engine draws once more, with the dashes held: that picture must not be seen.
    await page.waitForTimeout(500);
    await expect(scene(page).locator('canvas[data-engine]')).toBeHidden();
    const rest = await draws(page);
    const after = await shot(page);
    expect([after.w, after.h]).toEqual([before.w, before.h]);
    expect(Buffer.compare(Buffer.from(after.px), Buffer.from(before.px)), 'the picture').toBe(0);
    await page.waitForTimeout(500);
    expect(await draws(page)).toBe(rest);
  });
});

test('e2e:boxes without an engine 3D is off, in words', async ({ page }) => {
  await goTo(page, 'map', '&engine=canvas2d');
  await to3d(page);
  await expect(scene(page)).toHaveAttribute('data-box-scene', 'off');
  await expect(scene(page)).toHaveAttribute('data-engine-reason', 'forced');
  await expect(page.getByRole('radio', { name: '3D' })).toBeDisabled();
  await expect(scene(page).getByText('3D needs the GPU engine')).toBeVisible();
  await expect(scene(page).locator('[data-box-flat]')).toBeVisible();
});

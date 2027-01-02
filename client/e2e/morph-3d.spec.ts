/**
 * `e2e:morph-3d`, `e2e:morph-3d-2000`, `e2e:morph-3d-single`, `e2e:morph-3d-overlays` (#69 Part 1,
 * plan §3.6, §4.5, §4.5a, §4.6, §5; VIZ-031, VIZ-147, VIZ-085, VL-016, T27-012), on the gallery's
 * 3D set; the style pages' points and bars (#410 part 2, T27 §4.3). The engine legs run in the engine projects (`lavapipe`, `swiftshader`, and `gpu` when asked for);
 * the hooks' legs (lanes and plane alphas, `window.__dashTest`) in `probe`. The Canvas 2D leg runs
 * in the main suite on Chromium, Firefox and WebKit: the button is disabled with its reason.
 */
import { expect, test, type Page } from '@playwright/test';
import { TIERS, leg, tierOf, expectWithin } from './engine.ts';
import { open } from './helpers.ts';
import {
  SET_3D,
  button3d,
  chart,
  entry,
  frameIdOf,
  seenP,
  watchP,
  type TestHooks,
} from './view3d.ts';

const OVERLAYS = ['line-regions', 'line-threshold-areas', 'line-ranged-events', 'line-two-axes'];
/** The morph's length plus two frames of slack on a loaded host. */
const MORPH_MS = 300 + 2 * 50;

async function ready(page: Page, id: string): Promise<void> {
  await expect(chart(page, id)).toHaveAttribute('data-view3d', '2d');
  await expect(button3d(page, id)).toBeEnabled();
}

/** Morphs `id` with the button and returns how long `data-view3d` took to read `3d`. */
async function morphIn(page: Page, id: string): Promise<number> {
  const t0 = Date.now();
  await button3d(page, id).click();
  await expect(chart(page, id)).toHaveAttribute('data-view3d', '3d', { timeout: 2_000 });
  await expect(chart(page, id)).toHaveAttribute('data-view-p', '1', { timeout: 2_000 });
  return Date.now() - t0;
}

test.describe('e2e:morph-3d (engine)', () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
  test.beforeEach(({}, info) => {
    test.skip(TIERS[info.project.name] === undefined, 'engine projects only');
  });

  test('e2e:morph-3d line: the button morphs in within 300 ms and T returns', async ({
    page,
  }, info) => {
    await leg(info, async () => {
      await open(page, `${SET_3D}${tierOf(info).query}`);
      await ready(page, 'line-multi');
      await watchP(page, 'line-multi');
      const ms = await morphIn(page, 'line-multi');
      expectWithin(info, ms, MORPH_MS + 400, 'line-multi: the morph');
      const ps = await seenP(page, 'line-multi');
      // Fluid: intermediate frames between 0 and 1.
      expect(ps.filter((p) => p > 0 && p < 1).length).toBeGreaterThan(2);
      await expect(button3d(page, 'line-multi')).toHaveAttribute('aria-pressed', 'true');
      await entry(page, 'line-multi').getByRole('slider').focus();
      await page.keyboard.press('t');
      await expect(chart(page, 'line-multi')).toHaveAttribute('data-view3d', '2d', {
        timeout: 2_000,
      });
      await expect(chart(page, 'line-multi')).toHaveAttribute('data-view-p', '0');
    });
  });

  test('e2e:morph-3d styles: points and bars morph in and out with their marks', async ({
    page,
  }, info) => {
    // #410 part 2: the style pages' sprites and boxes come in over the morph and leave with it.
    await leg(info, async () => {
      await open(page, `${SET_3D}&styles=1${tierOf(info).query}`);
      for (const id of ['line-points', 'line-bars', 'line-bars-stacked']) {
        await chart(page, id).scrollIntoViewIfNeeded();
        await ready(page, id);
        const flat = await chart(page, id).screenshot();
        await watchP(page, id);
        const ms = await morphIn(page, id);
        expectWithin(info, ms, MORPH_MS + 400, `${id}: the morph`);
        const ps = await seenP(page, id);
        expect(ps.filter((p) => p > 0 && p < 1).length, id).toBeGreaterThan(2);
        // The 3D form is drawn: not the 2D picture.
        expect((await chart(page, id).screenshot()).equals(flat), id).toBe(false);
        await button3d(page, id).click();
        await expect(chart(page, id)).toHaveAttribute('data-view-p', '0', { timeout: 2_000 });
      }
    });
  });

  test('e2e:morph-3d line: reduced motion cuts in one frame, both ways', async ({ page }, info) => {
    await leg(info, async () => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await open(page, `${SET_3D}${tierOf(info).query}`);
      await ready(page, 'line-multi');
      await watchP(page, 'line-multi');
      await button3d(page, 'line-multi').click();
      await expect(chart(page, 'line-multi')).toHaveAttribute('data-view-p', '1');
      await button3d(page, 'line-multi').click();
      await expect(chart(page, 'line-multi')).toHaveAttribute('data-view-p', '0');
      expect(await seenP(page, 'line-multi')).toEqual([1, 0]);
    });
  });

  test('e2e:morph-3d-single: the ribbon while −7d loads, then lanes 0 and 1 with its failure', async ({
    page,
  }, info) => {
    await leg(info, async () => {
      await open(page, `${SET_3D}${tierOf(info).query}&compare=7d-slow-fail`);
      await ready(page, 'line-single');
      await morphIn(page, 'line-single');
      const notice = entry(page, 'line-single').getByRole('status');
      await expect(notice).toHaveText('Loading comparison layers (−1d, −7d)…');
      await expect(chart(page, 'line-single')).toHaveAttribute('data-compare', 'ribbon');
      await expect(notice).toHaveText(/^Comparison −7d failed: /, { timeout: 5_000 });
      await expect(chart(page, 'line-single')).toHaveAttribute('data-compare', 'lanes:0,1');
    });
  });

  test('e2e:morph-3d-single: both failed keeps the ribbon and says so', async ({ page }, info) => {
    await leg(info, async () => {
      await open(page, `${SET_3D}${tierOf(info).query}&compare=fail`);
      await ready(page, 'line-single');
      await morphIn(page, 'line-single');
      await expect(entry(page, 'line-single').getByRole('status')).toHaveText(
        /^Comparison layers failed: /,
        { timeout: 5_000 },
      );
      await expect(chart(page, 'line-single')).toHaveAttribute('data-compare', 'ribbon');
    });
  });

  for (const id of OVERLAYS) {
    test(`e2e:morph-3d-overlays ${id}: T morphs in and out, reduced motion cuts`, async ({
      page,
    }, info) => {
      await leg(info, async () => {
        await open(page, `${SET_3D}${tierOf(info).query}`);
        await ready(page, id);
        expectWithin(info, await morphIn(page, id), MORPH_MS + 400, `${id}: the morph`);
        await entry(page, id).getByRole('slider').focus();
        await page.keyboard.press('t');
        await expect(chart(page, id)).toHaveAttribute('data-view-p', '0', { timeout: 2_000 });
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await watchP(page, id);
        await page.keyboard.press('t');
        await expect(chart(page, id)).toHaveAttribute('data-view-p', '1');
        await page.keyboard.press('Escape');
        await expect(chart(page, id)).toHaveAttribute('data-view-p', '0');
        expect(await seenP(page, id)).toEqual([1, 0]);
      });
    });
  }
});

test.describe('e2e:morph-3d (hooks)', () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== 'probe', 'the probe build');
  });

  async function hooks(page: Page): Promise<void> {
    await open(page, `${SET_3D}&engine=wasm&mode=t2`);
    await page.waitForFunction(() => '__dashTest' in window);
  }

  const instances = (page: Page, frame: string, p: number) =>
    page.evaluate(
      ([f, q]) => (window as unknown as { __dashTest: TestHooks }).__dashTest.instances(f, q),
      [frame, p] as const,
    );

  test('e2e:morph-3d-2000: every lane at p ≥ 0.5, the 2D cap fading in, 500 in 2D', async ({
    page,
  }) => {
    await hooks(page);
    await ready(page, 'line-2000');
    await expect(entry(page, 'line-2000')).toContainText(/500 of 2,?000 series/);
    const f = await frameIdOf(page, 'line-2000');
    expect((await instances(page, f, 0)).series).toBe(500);
    for (const p of [0.25, 0.5, 0.75, 1]) {
      const r = await instances(page, f, p);
      expect(r.series, `p = ${String(p)}`).toBe(2_000);
      expect(new Set(r.lanes).size, `p = ${String(p)}`).toBe(2_000);
      expect(r.fadeFrom).toBe(500);
      if (p <= 0.5) expect(r.fadeAlpha).toBe(0);
      if (p === 1) expect(r.lanes).toEqual(Array.from({ length: 2_000 }, (_, i) => i));
    }
  });

  test('e2e:morph-3d-overlays: the planes are full only at p = 1', async ({ page }) => {
    await hooks(page);
    for (const id of OVERLAYS) {
      await ready(page, id);
      const f = await frameIdOf(page, id);
      // The frame answers once it is sized and has its camera (an entry scrolled into view).
      await expect.poll(async () => instances(page, f, 0.5), { message: id }).not.toBeNull();
      const half = await instances(page, f, 0.5);
      const most = await instances(page, f, 0.9);
      const full = await instances(page, f, 1);
      // Two axes put the right axis's series on lanes behind a gap: no planes of its own.
      if (id !== 'line-two-axes') expect(full.planes, id).toBeGreaterThan(0);
      expect(half.planeAlpha, id).toBe(0);
      expect(most.planeAlpha, id).toBeGreaterThan(0);
      expect(most.planeAlpha, id).toBeLessThan(1);
      expect(full.planeAlpha, id).toBe(1);
    }
  });
});

test.describe('e2e:morph-3d (Canvas 2D)', () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
  test.beforeEach(({}, info) => {
    test.skip(
      TIERS[info.project.name] !== undefined || info.project.name === 'probe',
      'main suite',
    );
  });

  test('e2e:morph-3d: on Canvas 2D the button is disabled and says why', async ({ page }) => {
    await open(page, `${SET_3D}&engine=canvas2d`);
    const b = button3d(page, 'line-multi');
    await expect(b).toBeVisible();
    await expect(b).toBeDisabled();
    await expect(b).toHaveAccessibleDescription('3D needs the GPU engine');
    await entry(page, 'line-multi').getByRole('slider').focus();
    await page.keyboard.press('t');
    await expect(chart(page, 'line-multi')).toHaveAttribute('data-view3d', '2d');
  });
});

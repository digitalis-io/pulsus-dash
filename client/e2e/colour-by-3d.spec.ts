/**
 * `e2e:colour-by` in 3D (#485; T30 §10 C5, T30-004, T30 §4.3): a panel coloured `auto` with
 * thresholds is in series colours in 2D and in Series + thresholds in 3D (owner decision
 * 2026-12-01); across the open morph the workspace's colour bar fades in with the morph's weight;
 * the workspace's Colour control starts at Series + thresholds and switches the source, and the picture changes (engine projects); the switch
 * uploads no instances: the renderer's value-upload counters are unchanged (the probe build's
 * hooks: the value-upload counters, as bench:morph-3d counts them).
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { TIERS, leg, tierOf } from './engine.ts';
import { open } from './helpers.ts';
import { SET_3D, button3d, chart, type TestHooks } from './view3d.ts';

const ID = 'line-colour-auto';

/** Opens the entry's workspace; resolves once its chart is in 3D, with the bar's opacities seen. */
async function openWorkspace(page: Page): Promise<{ dialog: Locator; ws: Locator; ops: number[] }> {
  await expect(chart(page, ID)).toHaveAttribute('data-frame-ready', 'true', { timeout: 20_000 });
  // 2D: series colours, no bar.
  await expect(chart(page, ID).locator('[data-colour-bar]')).toHaveCount(0);
  // The bar's opacities from before the workspace opens (its morph may start at once).
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __op: string[] }).__op = seen;
    new MutationObserver(() => {
      const b = document.querySelector<HTMLElement>('[data-workspace-3d] [data-colour-bar]');
      if (b !== null) seen.push(b.style.opacity);
    }).observe(document.body, { attributes: true, subtree: true, childList: true });
  });
  // Bounded: where 3D is unavailable (the report-only WebGPU leg) the button stays disabled, and
  // an unbounded click would wait out the test (#687).
  await button3d(page, ID).click({ timeout: 20_000 });
  const dialog = page.getByRole('dialog');
  const ws = dialog.locator('[data-frame-id]');
  await expect(ws).toHaveAttribute('data-frame-ready', 'true', { timeout: 20_000 });
  await expect(ws).toHaveAttribute('data-view-p', '1', { timeout: 8_000 });
  await expect(ws.locator('[data-colour-bar]')).toHaveAttribute('data-colour-bar', 'thresholds');
  const ops = await page.evaluate(() =>
    (window as unknown as { __op: string[] }).__op.filter((o) => o !== '').map(Number),
  );
  return { dialog, ws, ops };
}

test.describe('e2e:colour-by (engine)', () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
  test.beforeEach(({}, info) => {
    test.skip(TIERS[info.project.name] === undefined, 'engine projects only');
  });

  test('e2e:colour-by: auto fades the bands bar in over the morph; the control switches', async ({
    page,
  }, info) => {
    // Past the waits below (up to 68 s): a failure of the report-only WebGPU leg is then an
    // error `leg` reports, not the test's timeout (#687).
    test.setTimeout(120_000);
    await leg(info, async () => {
      await open(page, `${SET_3D}&workspace=1${tierOf(info).query}`);
      const { dialog, ws, ops } = await openWorkspace(page);
      expect(ops.at(-1)).toBe(1);
      expect(
        ops.some((o) => o > 0 && o < 1),
        `opacities ${ops.join(',')}`,
      ).toBe(true);
      const radio = (name: string): Locator => dialog.getByRole('radio', { name, exact: true });
      await expect(radio('Series + thresholds')).toHaveAttribute('aria-checked', 'true');
      // The base band is neutral: its lines keep their series colours.
      await expect(ws.locator('[data-colour-bar] [data-band="series"]')).toHaveCount(1);
      const canvas = ws.locator('canvas:not([data-retired])');
      const seriesBands = await canvas.screenshot();
      await radio('Thresholds').click();
      await expect(ws.locator('[data-colour-bar] [data-band="series"]')).toHaveCount(0);
      await expect.poll(async () => (await canvas.screenshot()).equals(seriesBands)).toBe(false);
      const bands = await canvas.screenshot();
      await radio('Value').click();
      await expect(ws.locator('[data-colour-bar]')).toHaveAttribute('data-colour-bar', 'value');
      await expect.poll(async () => (await canvas.screenshot()).equals(bands)).toBe(false);
      await radio('Series').click();
      await expect(ws.locator('[data-colour-bar]')).toHaveCount(0);
    });
  });
});

test.describe('e2e:colour-by (hooks)', () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== 'probe', 'the probe build');
  });

  test('e2e:colour-by: the workspace switch uploads no instances', async ({ page }) => {
    await open(page, `${SET_3D}&workspace=1&engine=wasm&mode=t2`);
    await page.waitForFunction(() => '__dashTest' in window);
    const { dialog, ws } = await openWorkspace(page);
    const id = await ws.getAttribute('data-frame-id');
    if (id === null) throw new Error('no frame id');
    // The value uploads (bench:morph-3d's count): encoded slabs and staged slices.
    const counters = async (): Promise<number[]> => {
      const c = await page.evaluate(
        (f) => (window as unknown as { __dashTest: TestHooks }).__dashTest.counters(f),
        id,
      );
      return [c.valueEncodes, c.valueSlices];
    };
    const drawn = (): Promise<unknown> =>
      page.evaluate(
        (f) => (window as unknown as { __dashTest: TestHooks }).__dashTest.nextDrawn(f),
        id,
      );
    const before = await counters();
    for (const name of ['Value', 'Series', 'Thresholds', 'Series + thresholds']) {
      // The frame's next draw is the switch's (an idle frame draws nothing).
      const next = drawn();
      await dialog.getByRole('radio', { name, exact: true }).click();
      await next;
      expect(await counters(), name).toEqual(before);
    }
  });
});

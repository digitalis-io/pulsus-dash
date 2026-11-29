/**
 * `e2e:no-dom-vis` (#69 Part 1, plan §5; VIZ-001, T05): every panel of an `ENGINE_KINDS` kind is
 * drawn by the GPU engine, on T1 (Chromium WebGPU) and T2 (`?mode=t2`), MT and ST. In the page,
 * `getContext` of `HTMLCanvasElement` and `OffscreenCanvas` is wrapped before load; in the worker,
 * the test build's hook (`wasm/testHooks.worker.ts`) wraps it and maps each context to its
 * viewport (`__dashTest.contexts`). No active chart has a `'2d'` context, every active viewport has
 * `webgpu` (T1) or `webgl2` (T2), no chart plot holds an `<svg>`, and every viewport shares the one
 * device (`__dashTest.device`).
 */
import { expect, test } from '@playwright/test';
import { open } from './helpers.ts';
import { SET_3D, type TestHooks } from './view3d.ts';

/** The ENGINE_KINDS panels of the 3D set (Part 1: line). */
const ENGINE_PANELS = ['line-multi', 'line-single', 'line-two-axes', 'axes-3l1r'];

/**
 * The legs: the tier is the one the page booted (`<html data-dash-status>` 1 WebGPU, 2 WebGL2): in
 * the image Dawn lists no lavapipe adapter, so T1 runs where the browser has WebGPU.
 */
const LEGS = [
  { name: 'MT', query: '&engine=wasm' },
  { name: 'MT T2', query: '&engine=wasm&mode=t2' },
  { name: 'ST', query: '&engine=wasm&mode=st' },
] as const;

test.describe('e2e:no-dom-vis', () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== 'probe', 'the probe build');
  });

  for (const leg of LEGS) {
    test(`e2e:no-dom-vis ${leg.name}: GPU contexts only, one device`, async ({ page }) => {
      await page.addInitScript(() => {
        const seen: { el: string; type: string }[] = [];
        (window as unknown as { __pageContexts: typeof seen }).__pageContexts = seen;
        for (const proto of [HTMLCanvasElement.prototype, OffscreenCanvas.prototype]) {
          const orig = Reflect.get(proto, 'getContext') as (
            this: unknown,
            ...a: unknown[]
          ) => unknown;
          Object.defineProperty(proto, 'getContext', {
            configurable: true,
            value(this: HTMLCanvasElement | OffscreenCanvas, type: string, ...rest: unknown[]) {
              const host =
                this instanceof HTMLCanvasElement
                  ? (this.closest('[data-gallery-id]')?.getAttribute('data-gallery-id') ?? '')
                  : 'offscreen';
              seen.push({ el: host, type });
              return orig.call(this, type, ...rest);
            },
          });
        }
      });
      await open(page, `${SET_3D}${leg.query}`);
      await page.waitForFunction(() => '__dashTest' in window);
      await expect(page.locator('html')).toHaveAttribute('data-dash-status', /^[12]$/);
      const status = await page.locator('html').getAttribute('data-dash-status');
      const l = { ...leg, type: status === '1' ? 'webgpu' : 'webgl2' };
      for (const id of ENGINE_PANELS) {
        await expect(
          page.locator(`[data-gallery-id="${id}"] canvas:not([data-retired])`),
        ).toHaveAttribute('data-engine', l.type === 'webgpu' ? 'wasm-webgpu' : 'wasm-webgl2');
      }
      const pageCtx = await page.evaluate(
        () =>
          (window as unknown as { __pageContexts: { el: string; type: string }[] }).__pageContexts,
      );
      expect(pageCtx.filter((c) => ENGINE_PANELS.includes(c.el) && c.type === '2d')).toEqual([]);
      const hooks = await page.evaluate(async () => {
        const h = (window as unknown as { __dashTest: TestHooks }).__dashTest;
        return { contexts: await h.contexts(), device: await h.device() };
      });
      const ids = await Promise.all(
        ENGINE_PANELS.map((id) =>
          page.locator(`[data-gallery-id="${id}"] [data-frame-id]`).getAttribute('data-frame-id'),
        ),
      );
      for (const f of ids) {
        const mine = hooks.contexts.filter((c) => c.frameId === f);
        expect(mine.length, `${String(f)}: a context`).toBeGreaterThan(0);
        expect(mine.every((c) => c.type === l.type || c.type === 'bitmaprenderer')).toBe(true);
        expect(mine.some((c) => c.type === '2d')).toBe(false);
      }
      expect(hooks.contexts.filter((c) => c.type === '2d')).toEqual([]);
      expect(hooks.device.devicesCreated).toBe(1);
      for (const id of ENGINE_PANELS) {
        await expect(page.locator(`[data-gallery-id="${id}"] [data-frame-id] svg`)).toHaveCount(0);
      }
    });
  }
});

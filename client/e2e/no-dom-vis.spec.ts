/**
 * `e2e:no-dom-vis` (#69 Part 1, plan §5; VIZ-001, T05): every panel of an `ENGINE_KINDS` kind is
 * drawn by the GPU engine, on T1 (Chromium WebGPU) and T2 (`?mode=t2`), MT and ST. In the page,
 * `getContext` of `HTMLCanvasElement` and `OffscreenCanvas` is wrapped before load; in the worker,
 * the test build's hook (`wasm/workerTestHooks.ts`) wraps it and maps each context to its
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
 * The four legs (plan §5): T1 (WebGPU) and T2 (WebGL2), each in MT and ST. A T2 leg forces WebGL2
 * (`mode=t2`, `mode=st-t2`) and runs in `probe`; a T1 leg needs a WebGPU adapter and runs in
 * `probe-webgpu` and, on a real GPU, in `gpu-probe`. Without its adapter it fails.
 */
const LEGS = [
  { name: 'T1 MT', query: '&engine=wasm', tier: 't1', st: false },
  { name: 'T2 MT', query: '&engine=wasm&mode=t2', tier: 't2', st: false },
  { name: 'T1 ST', query: '&engine=wasm&mode=st', tier: 't1', st: true },
  { name: 'T2 ST', query: '&engine=wasm&mode=st-t2', tier: 't2', st: true },
] as const;

test.describe('e2e:no-dom-vis', () => {
  for (const leg of LEGS) {
    test(`e2e:no-dom-vis ${leg.name}: GPU contexts only, one device`, async ({ page }, info) => {
      const own = leg.tier === 't1' ? ['probe-webgpu', 'gpu-probe'] : ['probe'];
      test.skip(!own.includes(info.project.name), `a leg of ${own.join(' and ')}`);
      await page.addInitScript(() => {
        const seen: { canvas: HTMLCanvasElement | OffscreenCanvas; el: string; type: string }[] =
          [];
        // Of the canvases that charts draw on now: one that stood in while the engine booted is retired.
        (window as unknown as { __pageContexts: () => unknown }).__pageContexts = () =>
          seen
            .filter(
              ({ canvas }) =>
                !(canvas instanceof HTMLCanvasElement) ||
                (canvas.isConnected && !('retired' in canvas.dataset)),
            )
            .map(({ el, type }) => ({ el, type }));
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
              seen.push({ canvas: this, el: host, type });
              return orig.call(this, type, ...rest);
            },
          });
        }
      });
      await open(page, `${SET_3D}${leg.query}`);
      await page.waitForFunction(() => '__dashTest' in window);
      await expect(page.locator('html')).toHaveAttribute('data-dash-status', /^[12]$/);
      const status = await page.locator('html').getAttribute('data-dash-status');
      // The engine mode the leg asks for.
      await expect(page.locator('html')).toHaveAttribute('data-dash-mode', leg.st ? 'st' : 'mt');
      expect(status, `${leg.name}: the tier`).toBe(leg.tier === 't1' ? '1' : '2');
      const l = { ...leg, type: leg.tier === 't1' ? 'webgpu' : 'webgl2' };
      for (const id of ENGINE_PANELS) {
        await expect(
          page.locator(`[data-gallery-id="${id}"] canvas:not([data-retired])`),
        ).toHaveAttribute('data-engine', l.type === 'webgpu' ? 'wasm-webgpu' : 'wasm-webgl2');
      }
      const pageCtx = await page.evaluate(() =>
        (
          window as unknown as { __pageContexts: () => { el: string; type: string }[] }
        ).__pageContexts(),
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

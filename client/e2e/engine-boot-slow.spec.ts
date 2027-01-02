/**
 * `e2e:engine-boot-slow` (#69 Part 1 §3.5, the boot race; T03 §9.3): over a slow network the engine
 * arrives after the frames' boot wait. The line frames draw on Canvas 2D meanwhile
 * (`data-engine-reason="boot-pending"`, the 3D button disabled), then every one moves to the engine
 * when the boot completes, the 3D button enabled and the boot logged once. A render worker script
 * slower than the boot timeout still boots: the timeout starts when the worker has loaded.
 */
import { expect, test, type Page } from '@playwright/test';
import { leg, tierOf, TIERS, type Tier } from './engine.ts';
import { open } from './helpers.ts';
import { SET_3D, button3d, chart, entry } from './view3d.ts';

const LINES = ['line-multi', 'line-single'];

/** Holds every request whose URL matches `re` for `ms` before it goes out. */
async function delay(page: Page, re: RegExp, ms: number): Promise<void> {
  await page.route(re, async (r) => {
    await new Promise((res) => setTimeout(res, ms));
    await r.continue();
  });
}

/** The boot log lines (`pulsus engine: …`, info) the page writes. */
function bootLog(page: Page): string[] {
  const seen: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'info' && m.text().startsWith('pulsus engine: ')) seen.push(m.text());
  });
  return seen;
}

async function startsOnCanvas2d(page: Page, id: string): Promise<void> {
  const live = entry(page, id).locator('canvas:not([data-retired])');
  await expect(live).toHaveAttribute('data-engine', 'canvas2d');
  await expect(chart(page, id)).toHaveAttribute('data-engine-reason', 'boot-pending');
  await expect(button3d(page, id)).toBeDisabled();
}

async function endsOnEngine(page: Page, id: string, tier: Tier, timeout: number): Promise<void> {
  const live = entry(page, id).locator('canvas:not([data-retired])');
  await expect(live).toHaveAttribute('data-engine', tier.engine, { timeout });
  await expect(chart(page, id)).not.toHaveAttribute('data-engine-reason', /./);
  await expect(button3d(page, id)).toBeEnabled();
  await expect(entry(page, id).locator('[data-engine-notice]')).toHaveCount(0);
}

test('e2e:engine-boot-slow: engine assets 3 s late, the line frames start on Canvas 2D and end on the engine', async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  await leg(info, async () => {
    const tier = tierOf(info);
    const log = bootLog(page);
    await delay(page, /\/assets\/dash-engine-/, 3_000);
    await open(page, `${SET_3D}${tier.query}`);
    for (const id of LINES) await startsOnCanvas2d(page, id);
    for (const id of LINES) await endsOnEngine(page, id, tier, 60_000);
    expect(log).toEqual([`pulsus engine: ready on ${tier.engine}`]);
  });
});

test('e2e:engine-boot-slow: a render worker slower than the boot timeout still boots the engine', async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  await leg(info, async () => {
    const tier = tierOf(info);
    const log = bootLog(page);
    // Past BOOT_TIMEOUT_MS (10 s) from the worker's spawn: only its own start counts.
    await delay(page, /\/assets\/dash-engine-(?:mt|st)-render/, 12_000);
    await open(page, `${SET_3D}${tier.query}`);
    await startsOnCanvas2d(page, 'line-multi');
    await endsOnEngine(page, 'line-multi', tier, 60_000);
    expect(await page.evaluate(() => sessionStorage.getItem('pulsus-dash.engine-failed'))).toBe(
      null,
    );
    expect(log).toEqual([`pulsus engine: ready on ${tier.engine}`]);
  });
});

/**
 * Prepends `stub` to the render worker's script (the worker's `navigator.gpu` is the one the engine
 * uses; an init script reaches only the page).
 */
async function stubWorkerGpu(page: Page, stub: string): Promise<void> {
  await page.route(/\/assets\/dash-engine-(?:mt|st)-render[^/]*\.js$/, async (r) => {
    const res = await r.fetch();
    await r.fulfill({ response: res, body: `${stub}\n${await res.text()}` });
  });
}

/** `requestDevice` rejects, as a driver that refuses the device would. */
const DEVICE_REJECTS = `GPUAdapter.prototype.requestDevice = function () {
  return Promise.reject(new DOMException('stubbed: device refused', 'OperationError'));
};`;

/**
 * An adapter below the WebGPU defaults: its limits read lower, and a device that asks above them is
 * refused, as such an adapter would.
 */
const LOW_ADAPTER = `(() => {
  const LOW = { maxTextureDimension2D: 4096, maxStorageBuffersPerShaderStage: 4, maxColorAttachments: 4, maxTextureArrayLayers: 128 };
  const real = Object.getOwnPropertyDescriptor(GPUAdapter.prototype, 'limits').get;
  const low = (a) => {
    const r = real.call(a);
    const o = {};
    for (const k in r) o[k] = k in LOW ? Math.min(LOW[k], r[k]) : r[k];
    return o;
  };
  Object.defineProperty(GPUAdapter.prototype, 'limits', { get() { return low(this); } });
  const request = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = function (d) {
    const l = low(this);
    for (const [k, v] of Object.entries((d && d.requiredLimits) || {})) {
      if (k in LOW && v > l[k]) return Promise.reject(new DOMException('stubbed: ' + k + ' above the adapter', 'OperationError'));
    }
    return request.call(this, d);
  };
})();`;

test.describe('e2e:engine-boot-slow WebGPU failures', () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
  test.beforeEach(({}, info) => {
    test.skip(TIERS[info.project.name]?.engine !== 'wasm-webgpu', 'the WebGPU projects only');
  });

  test('e2e:engine-boot-slow: requestDevice rejecting lands on WebGL2, logged, no notice', async ({
    page,
  }, info) => {
    // Gated even with the WebGPU leg report-only: it ends on WebGL2, whatever WebGPU draws.
    const log = bootLog(page);
    await stubWorkerGpu(page, DEVICE_REJECTS);
    await open(page, `${SET_3D}&engine=wasm`);
    const t2 = { ...tierOf(info), engine: 'wasm-webgl2' as const };
    await endsOnEngine(page, 'line-multi', t2, 30_000);
    expect(log).toEqual(['pulsus engine: ready on wasm-webgl2']);
  });

  test('e2e:engine-boot-slow: an adapter below the WebGPU defaults still gets a WebGPU device', async ({
    page,
  }, info) => {
    await leg(info, async () => {
      const log = bootLog(page);
      await stubWorkerGpu(page, LOW_ADAPTER);
      await open(page, `${SET_3D}&engine=wasm`);
      await endsOnEngine(page, 'line-multi', tierOf(info), 30_000);
      expect(log).toEqual(['pulsus engine: ready on wasm-webgpu']);
    });
  });
});

/** Seeds the session's failure flag once (a reload keeps what the page wrote). */
async function seedFailure(page: Page, count: string, reason: string): Promise<void> {
  await page.addInitScript(
    ([c, r]) => {
      if (sessionStorage.getItem('e2e-seeded') !== null) return;
      sessionStorage.setItem('e2e-seeded', '1');
      sessionStorage.setItem('pulsus-dash.engine-failed', c);
      sessionStorage.setItem('pulsus-dash.engine-failed-reason', r);
    },
    [count, reason] as const,
  );
}

const flag = (page: Page): Promise<string | null> =>
  page.evaluate(() => sessionStorage.getItem('pulsus-dash.engine-failed'));

test('e2e:engine-boot-slow: a failure earlier in the session retries the engine, which starts and clears the flag', async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  await leg(info, async () => {
    const tier = tierOf(info);
    const log = bootLog(page);
    await seedFailure(page, '1', 'engine status timeout');
    await open(page, `${SET_3D}${tier.query}`);
    for (const id of LINES) await endsOnEngine(page, id, tier, 60_000);
    expect(await flag(page)).toBeNull();
    await expect(page.locator('[data-engine-mode-banner]')).toHaveCount(0);
    expect(log).toEqual([
      'pulsus engine: retrying:1:engine status timeout',
      `pulsus engine: ready on ${tier.engine}`,
    ]);
  });
});

test('e2e:engine-boot-slow: three failures stop the retry; Retry GPU in the banner clears them and the engine starts', async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  await leg(info, async () => {
    const tier = tierOf(info);
    await seedFailure(page, '3', 'engine status timeout');
    await open(page, `${SET_3D}${tier.query}`);
    const live = entry(page, 'line-multi').locator('canvas:not([data-retired])');
    await expect(live).toHaveAttribute('data-engine', 'canvas2d');
    await expect(chart(page, 'line-multi')).toHaveAttribute(
      'data-engine-reason',
      'boot-failed:engine status timeout',
    );
    const banner = page.locator('[data-engine-mode-banner="failed"]');
    await expect(banner).toBeVisible();
    await banner.getByRole('button', { name: 'Retry GPU' }).click();
    await endsOnEngine(page, 'line-multi', tier, 60_000);
    expect(await flag(page)).toBeNull();
    await expect(page.locator('[data-engine-mode-banner]')).toHaveCount(0);
  });
});

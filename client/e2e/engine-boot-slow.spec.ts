/**
 * `e2e:engine-boot-slow` (#69 Part 1 §3.5, the boot race; T03 §9.3): over a slow network the engine
 * arrives after the frames' boot wait. The line frames draw on Canvas 2D meanwhile
 * (`data-engine-reason="boot-pending"`, the 3D button disabled), then every one moves to the engine
 * when the boot completes, the 3D button enabled and the boot logged once. A render worker script
 * slower than the boot timeout still boots: the timeout starts when the worker has loaded.
 */
import { expect, test, type Page } from '@playwright/test';
import { leg, tierOf, type Tier } from './engine.ts';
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

/** The boot log lines (`pulsus engine: …`) the page writes. */
function bootLog(page: Page): string[] {
  const seen: string[] = [];
  page.on('console', (m) => {
    if (m.text().startsWith('pulsus engine: ')) seen.push(m.text());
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

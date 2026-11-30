// Does a 1,808-series chart present its 3D view without further input? Screenshots at 2, 6 and
// 15 s after the morph's record reached p = 1, the pointer kept away.
import { chromium } from '@playwright/test';
const browser = await chromium.launch({ channel: 'chromium', args: ['--use-angle=vulkan', '--enable-features=Vulkan', '--use-vulkan=native', '--ignore-gpu-blocklist', '--disable-vulkan-surface'] });
const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage();
await page.goto(`http://127.0.0.1:5199${process.env.EXPLORE}`);
const frame = page.locator('[data-chart-frame]').first();
await frame.waitFor({ timeout: 60000 });
await page.waitForTimeout(6000);
await frame.getByRole('button', { name: '3D view' }).click();
const dialog = page.getByRole('dialog');
await dialog.locator('[data-frame-id][data-view-p="1"]').waitFor({ timeout: 30000 });
const t0 = Date.now();
for (const s of [2, 6, 15]) {
  await page.waitForTimeout(s * 1000 - (Date.now() - t0));
  await dialog.screenshot({ path: `/s/probe-${s}s.png` });
}
const ws = dialog.locator('[data-frame-id]');
console.log(await ws.getAttribute('data-view3d'), await ws.getAttribute('data-frame-drawn'));
await browser.close();

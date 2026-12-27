/**
 * `e2e:chart-tap` (#871; T25-005): a finger's tap on a line, time bars, a heatmap and a state timeline opens the
 * Inspector as a mouse's click does, on a board and in Explore; a finger that scrolls the page over a chart opens
 * nothing. That a tap on an alert's mark opens the alert is `e2e:alert-chart-link`'s. Chromium only (the scroll is
 * sent as raw touches).
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import type { PanelInput } from './boardApi.ts';
import {
  aside,
  boardUrl,
  e,
  heading,
  HIST,
  iso,
  K_FROM,
  K_TO,
  P99,
  P_T,
  panel,
  withBoard,
} from './inspectorBoards.ts';

/** The histogram transcript's hour. */
const W0 = Date.UTC(2026, 0, 1);
const PANELS: PanelInput[] = (
  [
    ['line', P99],
    ['bars', P99],
    ['heatmap', HIST],
    ['stateTimeline', P99],
  ] as const
).map(([kind, text], i) => ({
  id: `p${String(i + 1)}`,
  title: `a ${kind}`,
  text,
  grid: [0, 8 * i, 12, 8],
  vis: { kind },
}));

/** 13:41:30 as a part of the window. */
const AT = (P_T - K_FROM) / (K_TO - K_FROM);

/** The page point `fy` down the chart's plot and `fx` along it. */
async function pointIn(frame: Locator, fy: number, fx = AT): Promise<{ x: number; y: number }> {
  await frame.evaluate((el) => {
    el.scrollIntoView({ block: 'center' });
  });
  const box = await frame.boundingBox();
  const [x = 0, y = 0, w = 0, h = 0] =
    (await frame.getAttribute('data-plot'))?.split(',').map(Number) ?? [];
  if (box === null) throw new Error('no chart');
  return {
    x: Math.round(box.x + x + fx * w),
    y: box.y + y + fy * h,
  };
}

/** A finger that goes down at `p` and slides up by `dy`. */
async function swipe(page: Page, p: { x: number; y: number }, dy: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', y?: number) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: y === undefined ? [] : [{ x: p.x, y }],
    });
  await touch('touchStart', p.y);
  for (let k = 1; k <= 8; k++) await touch('touchMove', p.y - (dy * k) / 8);
  await touch('touchEnd');
  await cdp.detach();
}

const ready = '[data-chart-frame][data-frame-drawn="true"]';

test.describe('e2e:chart-tap (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 820, height: 1100 }, hasTouch: true });

  test('on a board, each kind; a scroll opens nothing', async ({ page, request }) => {
    await withBoard(
      page,
      request,
      'taps',
      PANELS,
      (uid) => boardUrl(uid, K_FROM, K_TO),
      async () => {
        for (const { id, title } of PANELS) {
          const frame = panel(page, id).locator(ready);
          await panel(page, id).scrollIntoViewIfNeeded();
          await frame.waitFor();
          if (id === 'p1') await expect(panel(page, id)).toHaveAttribute('data-rank', '1');
          const from = await pointIn(frame, 0.5);
          const top = (await frame.boundingBox())?.y ?? 0;
          // Up, but down on the last panels: under them there is nothing to scroll to.
          await swipe(page, from, id === 'p1' ? 120 : -120);
          await expect.poll(async () => (await frame.boundingBox())?.y).not.toBe(top);
          await page.waitForTimeout(400);
          await expect(aside(page)).toHaveCount(0);

          const p = await pointIn(frame, title === 'a bars' ? 0.97 : 0.12);
          await page.touchscreen.tap(p.x, p.y);
          await expect(heading(page)).toHaveText(title);
          await page.getByRole('button', { name: 'Close Inspector' }).click();
          await expect(page.locator('[data-inspector]')).toHaveCount(0);
        }
      },
    );
  });

  test.describe('in Explore', () => {
    test.use({ viewport: { width: 1440, height: 900 } });

    for (const vis of ['line', 'bars', 'heatmap', 'stateTimeline']) {
      test(vis, async ({ page }) => {
        const heat = vis === 'heatmap';
        const q = heat ? 'sum by (le) (rate(http_request_duration_seconds_bucket[5m]))' : P99;
        const [from, to] = heat ? [W0, W0 + 3_600_000] : [K_FROM, K_TO];
        await page.goto(
          `/t/demo/explore/metrics?from=${e(iso(from))}&to=${e(iso(to))}&refresh=off&q=${e(q)}&vis=${vis}`,
        );
        const frame = page.locator(ready);
        await frame.waitFor();
        // The histogram has one column, the first, whose values are in the lowest bucket.
        const p = await (heat
          ? pointIn(frame, 0.98, 0.003)
          : pointIn(frame, vis === 'bars' ? 0.97 : 0.12));
        await page.touchscreen.tap(p.x, p.y);
        await expect(heading(page)).toHaveText('Query result');
      });
    }
  });
});

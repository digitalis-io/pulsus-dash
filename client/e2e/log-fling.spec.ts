/**
 * `e2e:log-fling` (#379; T26 L4, T26-060 to T26-066, T26-069; VIZ-034): the log list's own
 * position on the dev-only harness over the synthetic log API. Wheel flings across the old slice
 * ends travel their distance with no stall; the thumb and the minimap strip drag from the first
 * row to the last; nested scrollers (a long line, an open tree) take the wheel first; keys page
 * from a focused row; a wheel at the list's end chains to the board or the page; a touch drag
 * moves the list 1:1 and flings on; measured tall rows never move the top row. Chromium only
 * (owner policy; Firefox and WebKit are #462).
 */
import { expect, test, type CDPSession, type Locator, type Page } from '@playwright/test';
import { size } from '../src/styles/tokens.ts';
import { open } from './helpers.ts';
import {
  MAX_ENTRIES,
  atRest,
  centre,
  frames,
  markFrames,
  openBench,
  position,
  rowBoxes,
  scrollBy,
  scrollToOrd,
  stallsOf,
  type BenchConfig,
  type FrameRecord,
} from './logStreamBench.ts';

const ROW = size['log-row'];
const MAX_ROW_PX = 100 * ROW;
const E7_CONFIG: BenchConfig = {
  total: 3_000,
  prefillTo: 3_000,
  capEntries: MAX_ENTRIES,
  latencyMs: 0,
  wrap: true,
  lineLength: 40_000,
  wrapEstimate: 'row',
};

/** The px of `t` from the list's top over 24 px rows. */
const pxOf = (p: { index: number; offset: number } | null): number =>
  (p?.index ?? 0) * ROW + (p?.offset ?? 0);

/** A CDP mouse-wheel gesture at the viewport's centre: −30 000 px (down) at 6 000 px/s. */
async function fling(page: Page, cdp: CDPSession): Promise<void> {
  const c = await centre(page);
  await cdp.send('Input.synthesizeScrollGesture', {
    x: c.x,
    y: c.y,
    yDistance: -30_000,
    speed: 6_000,
    gestureSourceType: 'mouse',
  });
}

/** The nearest scrolling ancestor's (or the document's) scrollTop. */
async function outerScrollTop(el: Locator): Promise<number> {
  return el.evaluate((e) => {
    for (let p = e.parentElement; p !== null; p = p.parentElement) {
      const o = getComputedStyle(p).overflowY;
      if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight + 1) {
        if (!p.hasAttribute('data-log-scroller')) return p.scrollTop;
      }
    }
    return document.scrollingElement?.scrollTop ?? 0;
  });
}

/** Sets the nearest scrolling ancestor's (or the document's) scrollTop to its range less `room`;
 *  returns the range. */
async function outerScrollToEnd(el: Locator, room: number): Promise<number> {
  return el.evaluate((e, r) => {
    let s: Element | null = document.scrollingElement;
    for (let p = e.parentElement; p !== null; p = p.parentElement) {
      const o = getComputedStyle(p).overflowY;
      if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight + 1) {
        if (!p.hasAttribute('data-log-scroller')) {
          s = p;
          break;
        }
      }
    }
    if (s === null) return 0;
    const max = s.scrollHeight - s.clientHeight;
    s.scrollTop = Math.max(0, max - r);
    return max;
  }, room);
}

/** Wheels `dy` with the mouse over the part of `el` inside `within` and the window. */
async function wheelInside(page: Page, el: Locator, within: Locator, dy: number): Promise<void> {
  const a = await el.boundingBox();
  const b = await within.boundingBox();
  const vh = page.viewportSize()?.height ?? 900;
  if (a === null || b === null) throw new Error('no box');
  const top = Math.max(a.y, b.y, 0);
  const bottom = Math.min(a.y + a.height, b.y + b.height, vh);
  expect(bottom - top, 'a visible part to wheel over').toBeGreaterThan(8);
  await page.mouse.move(a.x + Math.min(400, a.width / 2), (top + bottom) / 2);
  await page.mouse.wheel(0, dy);
}

/** Wheels `dy` with the mouse over `el` (at its left edge plus `dx`). */
async function wheelOver(page: Page, el: Locator, dy: number, dx = 40): Promise<void> {
  const box = await el.boundingBox();
  if (box === null) throw new Error('no box');
  await page.mouse.move(box.x + Math.min(dx, box.width / 2), box.y + Math.min(40, box.height / 2));
  await page.mouse.wheel(0, dy);
}

const atBottom = (el: Locator): Promise<boolean> =>
  el.evaluate((e) => e.scrollTop >= e.scrollHeight - e.clientHeight - 1);

test.describe('e2e:log-fling', () => {
  test.describe.configure({ timeout: 300_000 });

  test('fling across: four flings over the old slice ends, no stall', async ({ page }) => {
    await openBench(page, { latencyMs: 0 }, 240_000);
    const cdp = await page.context().newCDPSession(page);
    for (const o of [199_000, 399_000, 599_000, 799_000]) {
      await scrollToOrd(page, o);
      await atRest(page);
      const before = await position(page);
      await markFrames(page);
      await fling(page, cdp);
      await atRest(page);
      const after = await position(page);
      const fs = await frames(page);
      const travel = pxOf(after) - pxOf(before);
      test.info().annotations.push({
        type: `fling from ${String(o)}`,
        description: `${travel.toFixed(0)} px in ${String(fs.length)} frames`,
      });
      expect(travel, `travel from ${String(o)}`).toBeGreaterThanOrEqual(29_400);
      expect(travel, `travel from ${String(o)}`).toBeLessThanOrEqual(30_600);
      expect(stallsOf(fs), `stalls from ${String(o)}`).toBe(0);
      expect(after?.ord ?? 0).toBeGreaterThan(o + 1_000);
    }
  });

  for (const minimap of [false, true]) {
    test(`thumb drag: ${minimap ? 'the minimap strip' : 'the scrollbar thumb'} from the first row to the last`, async ({
      page,
    }) => {
      await openBench(
        page,
        { latencyMs: 0, total: 1_000_000, prefillTo: 1_000_000, minimap },
        240_000,
      );
      const handle = page.locator(
        minimap ? '[data-log-minimap-strip]' : '[data-log-scrollbar-thumb]',
      );
      const box = await handle.boundingBox();
      if (box === null) throw new Error('no thumb');
      const track = await page
        .locator(minimap ? '[data-log-minimap-strip]' : '[data-log-scrollbar-track]')
        .boundingBox();
      if (track === null) throw new Error('no track');
      const x = box.x + box.width / 2;
      await page.mouse.move(x, box.y + 2);
      await page.mouse.down();
      const to = track.y + track.height + 20;
      for (let i = 1; i <= 60; i += 1) {
        await page.mouse.move(x, box.y + 2 + ((to - box.y - 2) * i) / 60);
        await page.waitForTimeout(50);
      }
      await page.mouse.up();
      await atRest(page);
      const last = await page.evaluate(() => {
        const r = document.querySelector('[aria-posinset="1000000"]')?.getBoundingClientRect();
        const b = document.querySelector('[data-log-scroller]')?.getBoundingClientRect();
        return r === undefined || b === undefined
          ? null
          : { top: r.top, bottom: r.bottom, boxTop: b.top, boxBottom: b.bottom };
      });
      expect(last, 'row 1 000 000 is mounted').not.toBeNull();
      expect(last?.top ?? 0).toBeGreaterThanOrEqual((last?.boxTop ?? 0) - 1);
      expect(last?.bottom ?? 0).toBeLessThanOrEqual((last?.boxBottom ?? 0) + 1);
      await expect(page.getByText('End of results')).toBeVisible();
    });
  }

  test('nested scroll: a long line and an open tree take the wheel first', async ({ page }) => {
    await page.setViewportSize({ width: 1_440, height: 900 });
    await openBench(page, { ...E7_CONFIG, page: 'log-json', jsonWide: true });
    await scrollToOrd(page, 3);
    await atRest(page);
    const row = page.locator('[data-log-row][data-ord="3"]');
    const line = row.locator('[data-log-line][data-log-nested]');
    await expect(line).toHaveCount(1);
    const at = await position(page);
    for (let i = 0; i < 200 && !(await atBottom(line)); i += 1) {
      const top = await line.evaluate((e) => e.scrollTop);
      await wheelOver(page, line, 300, 400);
      await expect.poll(() => line.evaluate((e) => e.scrollTop)).toBeGreaterThan(top);
      expect(await position(page), 'the list is still while the line scrolls').toEqual(at);
    }
    expect(await atBottom(line)).toBe(true);
    await wheelOver(page, line, 300, 400);
    await expect.poll(async () => pxOf(await position(page))).toBeGreaterThan(pxOf(at));

    // The tree: open it, then the same.
    await scrollToOrd(page, 3);
    await atRest(page);
    await row.locator('[data-log-disclosure]').click();
    const tree = row.locator('[data-log-tree]');
    await expect(tree).toHaveAttribute('data-log-nested', '');
    await scrollToOrd(page, 3);
    await atRest(page);
    // Bring the tree into view: the row's line is 100 lines high above it.
    await scrollBy(page, MAX_ROW_PX - 200);
    await atRest(page);
    const at2 = await position(page);
    for (let i = 0; i < 200 && !(await atBottom(tree)); i += 1) {
      const top = await tree.evaluate((e) => e.scrollTop);
      await wheelOver(page, tree, 300, 400);
      await expect.poll(() => tree.evaluate((e) => e.scrollTop)).toBeGreaterThan(top);
      expect(await position(page), 'the list is still while the tree scrolls').toEqual(at2);
    }
    expect(await atBottom(tree)).toBe(true);
    await wheelOver(page, tree, 300, 400);
    await expect.poll(async () => pxOf(await position(page))).toBeGreaterThan(pxOf(at2));
  });

  test('keys from a row: Page Down, End and Home move the list; focus stays on a row in view', async ({
    page,
  }) => {
    await openBench(page, { total: 10_000, prefillTo: 10_000, latencyMs: 0 });
    await page.locator('[data-log-row][data-ord="3"]').click();
    const inView = () =>
      page.evaluate(() => {
        const a = document.activeElement;
        const b = document.querySelector('[data-log-scroller]')?.getBoundingClientRect();
        if (!(a instanceof HTMLElement) || !a.hasAttribute('data-log-row') || b === undefined) {
          return false;
        }
        const r = a.getBoundingClientRect();
        return r.top >= b.top - 1 && r.bottom <= b.bottom + 1;
      });
    expect(await inView()).toBe(true);
    for (const k of ['PageDown', 'End', 'Home']) {
      const before = await position(page);
      await page.keyboard.press(k);
      await atRest(page);
      expect(await position(page), k).not.toEqual(before);
      expect(await inView(), `${k}: a row in view has focus`).toBe(true);
    }
    expect(await position(page)).toMatchObject({ index: 0, offset: 0 });
  });

  test('chaining: a wheel at the list end scrolls the board, then the page past a nested line', async ({
    page,
  }) => {
    await open(page, '/t/demo/board/b-1');
    const panel = page.locator('[data-panel]', {
      has: page.getByRole('heading', { level: 3, name: 'Errors', exact: true }),
    });
    await panel.scrollIntoViewIfNeeded();
    const list = panel.locator('[data-log-scroller]');
    await expect(panel.locator('[data-log-row]').first()).toBeVisible();
    await list.focus();
    await page.keyboard.press('End');
    await page.waitForTimeout(400);
    const at = await list.evaluate((e) => [e.dataset['logIndex'], e.dataset['logOffset']]);
    // The board 100 px short of its end, so it has room to scroll down.
    expect(await outerScrollToEnd(list, 100)).toBeGreaterThan(0);
    const board = await outerScrollTop(list);
    await wheelInside(page, list, list, 300);
    await expect.poll(() => outerScrollTop(list)).toBeGreaterThan(board);
    expect(await list.evaluate((e) => [e.dataset['logIndex'], e.dataset['logOffset']])).toEqual(at);

    // The harness: the list at its end, a nested line at its bottom; the wheel scrolls the page.
    await openBench(page, { ...E7_CONFIG, chain: true });
    const scroller = page.locator('[data-log-scroller=""]');
    // End until the end holds: rows estimated 24 px measure up to 2 400 px once mounted, which
    // moves the end further down (the top row stays put, T26-061).
    let held: string | null = null;
    for (let i = 0; i < 10; i += 1) {
      await scroller.focus();
      await page.keyboard.press('End');
      await atRest(page);
      const now = JSON.stringify(await position(page));
      if (now === held) break;
      held = now;
    }
    await page.waitForTimeout(400);
    const p = await position(page);
    // The line of the row at the top, scrolled to its bottom.
    const line = page.locator(
      `[data-log-row][data-index="${String(p?.index ?? -1)}"] [data-log-line][data-log-nested]`,
    );
    await line.evaluate((e) => {
      e.scrollTop = e.scrollHeight;
    });
    const pageTop = await outerScrollTop(scroller);
    await wheelInside(page, line, scroller, 300);
    await expect.poll(() => outerScrollTop(scroller)).toBeGreaterThan(pageTop);
    expect(await position(page)).toEqual(p);
  });

  test('touch: the list follows the finger 1:1 and flings on', async ({ browser }) => {
    const context = await browser.newContext({
      hasTouch: true,
      viewport: { width: 1_440, height: 3_400 },
    });
    const page = await context.newPage();
    try {
      await openBench(page, {
        total: 50_000,
        prefillTo: 20_000,
        capEntries: MAX_ENTRIES,
        latencyMs: 0,
      });
      await scrollToOrd(page, 1_000);
      await atRest(page);
      const cdp = await context.newCDPSession(page);
      const box = await page.locator('[data-log-scroller]').boundingBox();
      if (box === null) throw new Error('no box');
      expect(box.height, 'the scroller holds a 3 000 px drag').toBeGreaterThan(3_100);
      const x = box.x + 40;
      const y0 = box.y + box.height - 20;
      // The finger's own times, 16 ms apart: on a busy machine the events come later than that.
      const drag = async (step: number, moves: number, busyMs = 0): Promise<number> => {
        const began = Date.now() / 1_000;
        const at = (k: number): number => began + k * 0.016;
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          timestamp: at(0),
          touchPoints: [{ x, y: y0 }],
        });
        for (let k = 1; k <= moves; k += 1) {
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            timestamp: at(k),
            touchPoints: [{ x, y: y0 - k * step }],
          });
          await page.waitForTimeout(16);
        }
        // `busyMs`: the page is at work as the finger lifts, and hears of it only after that.
        const end = await page.evaluate((ms) => {
          const now = performance.now();
          if (ms > 0)
            setTimeout(() => {
              while (performance.now() < now + ms);
            }, 0);
          return now;
        }, busyMs);
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchEnd',
          timestamp: at(moves + 0.5),
          touchPoints: [],
        });
        return end;
      };
      // A slow drag: 60 moves of 50 px.
      await markFrames(page);
      const end = await drag(50, 60);
      await atRest(page);
      const fs: FrameRecord[] = await frames(page);
      const during = fs.filter((f) => f.t <= end);
      for (const f of during) {
        expect(Math.abs(f.moved - f.input), `frame at ${f.t.toFixed(0)}`).toBeLessThanOrEqual(1);
      }
      for (const f of fs) {
        if (f.jump !== null)
          expect(Math.abs(f.jump), `jump at ${f.t.toFixed(0)}`).toBeLessThanOrEqual(1);
      }
      expect(Math.abs(during.reduce((a, f) => a + f.input, 0) - 3_000)).toBeLessThanOrEqual(1);
      const rest = await position(page);
      await page.waitForTimeout(2_000);
      expect(await position(page), 'still at rest').toEqual(rest);
      // A fast drag: the list moves on for at least 500 ms after the finger lifts.
      await scrollToOrd(page, 1_000);
      await atRest(page);
      await markFrames(page);
      const fast = await drag(320, 6);
      await atRest(page);
      const lastMove = async (): Promise<number> =>
        Math.max(...(await frames(page)).filter((f) => f.moved !== 0).map((f) => f.t));
      expect((await lastMove()) - fast).toBeGreaterThanOrEqual(500);
      // So it does when the page is busy for 300 ms at the lift.
      await scrollToOrd(page, 1_000);
      await atRest(page);
      await markFrames(page);
      const late = await drag(320, 6, 300);
      await page.waitForTimeout(500);
      await atRest(page);
      expect((await lastMove()) - late).toBeGreaterThanOrEqual(800);
    } finally {
      await context.close();
    }
  });

  test('tall rows moving: measurement never moves the top row; no stall', async ({ page }) => {
    await page.setViewportSize({ width: 1_440, height: 900 });
    await openBench(page, E7_CONFIG);
    await scrollToOrd(page, 1_000);
    await atRest(page);
    await markFrames(page);
    const gutter = page.locator('[data-log-scroller=""]');
    for (let i = 0; i < 80; i += 1) {
      await wheelOver(page, gutter, 2_000, 30);
      await page.waitForTimeout(50);
    }
    await atRest(page);
    const fs = await frames(page);
    expect(fs.length).toBeGreaterThan(0);
    for (const f of fs) {
      if (f.jump !== null)
        expect(Math.abs(f.jump), `jump at ${f.t.toFixed(0)}`).toBeLessThanOrEqual(1);
    }
    expect(stallsOf(fs)).toBe(0);
    const { rows } = await rowBoxes(page);
    for (const r of rows) expect(r.height, `row ${String(r.ord)}`).toBeLessThanOrEqual(MAX_ROW_PX);
    const rest = await position(page);
    await page.waitForTimeout(2_000);
    expect(await position(page), 'still at rest').toEqual(rest);
  });
});

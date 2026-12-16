/**
 * `e2e:log-stream` (plan #66 Part B, B.4; from #379 the list's own position, T26 L4; PRF-020,
 * VIZ-034): the log stream on the dev-only harness over the synthetic log API. The top row keeps
 * its ordinal and offset across far-end eviction (fixed and wrapped rows) and the viewport never
 * scrolls natively; End reaches the last of 10⁶ held rows; a wrapped list ends on its last row
 * with rows of at most 100 lines and stays still at rest; wrapping keeps the top row; lines that
 * wrap past 100 lines scroll inside their rows. Chromium only (owner policy; Firefox and WebKit
 * are #462).
 */
import { expect, test, type Page } from '@playwright/test';
import { colour, size } from '../src/styles/tokens.ts';
import { LOGS_RESULT, open } from './helpers.ts';
import {
  MAX_ENTRIES,
  atRest,
  expectSameTop,
  openBench,
  position,
  rowBoxes,
  scrollToOrd,
  state,
  topRow,
  wheel,
  type BenchConfig,
} from './logStreamBench.ts';

/** A wrapped row's cap: 100 lines of `size.log-row` (24 px since #282 Part 2a: 2 400 px). */
const MAX_ROW_PX = 100 * size['log-row'];

const E7_CONFIG: BenchConfig = {
  total: 3_000,
  prefillTo: 3_000,
  capEntries: MAX_ENTRIES,
  latencyMs: 0,
  wrap: true,
  lineLength: 40_000,
  wrapEstimate: 'row',
};

/** Wheels down until the top row is in the last page of the prefilled buffer (the list's end
 *  before the wheel): the tail prefetch then extends the list and evicts head pages. A row, not a
 *  pixel target, since wrapped rows are estimated taller than they measure. */
async function wheelToNearEnd(page: Page, prefill: number): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    const top = await topRow(page);
    if (top !== null && top.ord >= prefill - 50) return;
    await wheel(page, 1_000);
  }
}

/** The E7 precondition: every mounted row's line wraps past 100 lines; each row is at most
 *  100 lines high and its line scrolls inside it. */
async function expectWrapsPast100(page: Page): Promise<void> {
  const { rows } = await rowBoxes(page);
  expect(rows.length).toBeGreaterThan(0);
  for (const r of rows) {
    expect(r.lines, `row ${String(r.ord)} wraps to ${r.lines.toFixed(1)} lines`).toBeGreaterThan(
      100,
    );
    expect.soft(r.height, `row ${String(r.ord)} height`).toBeLessThanOrEqual(MAX_ROW_PX);
    expect
      .soft(r.scrollHeight, `row ${String(r.ord)} scrolls inside`)
      .toBeGreaterThan(r.clientHeight);
  }
}

/** The viewport's native vertical offset: always 0 (T26-060). */
const viewportScrollTop = (page: Page): Promise<number> =>
  page.locator('[data-log-scroller=""]').evaluate((e) => e.scrollTop);

/** Row `posinset`'s box and the viewport's, or null when the row is not mounted. */
const rowIn = (page: Page, posinset: number) =>
  page.evaluate((n) => {
    const r = document.querySelector(`[aria-posinset="${String(n)}"]`)?.getBoundingClientRect();
    const b = document.querySelector('[data-log-scroller]')?.getBoundingClientRect();
    return r === undefined || b === undefined
      ? null
      : { top: r.top, bottom: r.bottom, boxTop: b.top, boxBottom: b.bottom };
  }, posinset);

test.describe('e2e:log-stream', () => {
  test.describe.configure({ timeout: 300_000 });

  for (const wrap of [false, true]) {
    test(`E1 eviction keeps the top row (${wrap ? 'wrapped' : 'fixed'} rows)`, async ({ page }) => {
      // Cap 6 000, not 3 000: with 1 000-row pages and the 2 000-row prefetch, the prefetch stops
      // 2 000–3 000 rows past the view, so a 6 000-row buffer always leaves two head pages outside
      // the shown rows to evict (a 3 000-row buffer leaves none).
      await openBench(page, {
        total: 50_000,
        prefillTo: 6_000,
        capEntries: 6_000,
        latencyMs: 0,
        wrap,
        ...(wrap ? { lineLength: 300 } : {}),
      });
      await wheelToNearEnd(page, 6_000);
      await atRest(page);
      const first = (await state(page)).firstOrd;
      const kept = await topRow(page);
      let evictions = 0;
      for (let i = 0; i < 20 && evictions < 2; i += 1) {
        const before = (await state(page)).firstOrd;
        await page.evaluate(() => window.__logStreamBench?.loadTail());
        await page.waitForTimeout(500);
        await atRest(page);
        const s = await state(page);
        if (s.firstOrd > before) {
          evictions = Math.floor((s.firstOrd - first) / 1_000);
          expectSameTop(kept, await topRow(page), `after eviction to ${String(s.firstOrd)}`);
        }
      }
      expect((await state(page)).firstOrd - first).toBeGreaterThanOrEqual(2_000);
      expectSameTop(kept, await topRow(page), 'at the end');
      expect(await viewportScrollTop(page), 'the viewport never scrolls natively').toBe(0);
    });
  }

  test('E3 End reaches the last of 10⁶ rows', async ({ page }) => {
    test.setTimeout(300_000);
    // All 10⁶ entries held (no page left to load), so the last row is row 10⁶.
    await openBench(page, { total: 1_000_000, prefillTo: 1_000_000, latencyMs: 0 }, 240_000);
    await scrollToOrd(page, 500_000);
    await atRest(page);
    // One End from the middle, no retry: it jumps a viewport short of the end, then glides.
    await page.locator('[data-log-scroller]').press('End');
    await atRest(page);
    const rects = await rowIn(page, 1_000_000);
    expect(rects, 'row 1 000 000 is mounted').not.toBeNull();
    expect(rects?.top ?? 0).toBeGreaterThanOrEqual((rects?.boxTop ?? 0) - 1);
    expect(rects?.bottom ?? 0).toBeLessThanOrEqual((rects?.boxBottom ?? 0) + 1);
    await expect(page.getByText('End of results')).toBeVisible();
    const s = await state(page);
    expect(s.held).toBe(1_000_000);
    expect(s.endOrd).toBe(1_000_000);
  });

  test('E4 wrap keeps the top row', async ({ page }) => {
    await openBench(page, {
      total: 5_000,
      prefillTo: 5_000,
      capEntries: MAX_ENTRIES,
      latencyMs: 0,
      lineLength: 400,
    });
    await scrollToOrd(page, 2_500);
    await atRest(page);
    expect((await topRow(page))?.ord).toBe(2_500);
    // The checkbox's input is visually hidden: press its label.
    await page.getByText('Wrap lines', { exact: true }).click();
    await expect(page.getByRole('checkbox', { name: 'Wrap lines' })).toBeChecked();
    await atRest(page);
    expect((await topRow(page))?.ord).toBe(2_500);
    const row = page.locator('[data-log-row][data-ord="2500"]');
    expect(await row.locator('[data-log-line]').evaluate((e) => e.textContent.length)).toBe(400);
    const h = (await row.boundingBox())?.height ?? 0;
    expect(h).toBeGreaterThanOrEqual(40);
    expect(h).toBeLessThanOrEqual(MAX_ROW_PX);
  });

  // Soft assertions: each of E5's checks is observed on its own (D13).
  test('E5 End reaches the last wrapped row and the list is still at rest', async ({ page }) => {
    await openBench(
      page,
      {
        total: 30_000,
        prefillTo: 30_000,
        capEntries: MAX_ENTRIES,
        latencyMs: 0,
        wrap: true,
        lineLength: 20_000,
      },
      240_000,
    );
    await page.locator('[data-log-scroller]').press('End');
    await atRest(page);
    const { rows } = await rowBoxes(page);
    for (const r of rows)
      expect.soft(r.height, `row ${String(r.ord)}`).toBeLessThanOrEqual(MAX_ROW_PX);
    const rects = await rowIn(page, 30_000);
    expect.soft(rects, 'row 30 000 is mounted').not.toBeNull();
    expect.soft(rects?.bottom ?? 0).toBeGreaterThan(rects?.boxTop ?? 0);
    expect.soft(rects?.top ?? 0).toBeLessThan(rects?.boxBottom ?? 0);
    const at = await position(page);
    await page.waitForTimeout(2_000);
    expect.soft(await position(page), 'position at rest').toEqual(at);
  });

  // The E7 workload: every mounted line of the E7 config wraps past 100 lines, its row stays at
  // most 100 lines high and the line scrolls inside it, at rest after scrollToOrd(1 000) and after
  // wheeling.
  test('E7 workload: every mounted line wraps past 100 lines', async ({ page }) => {
    await page.setViewportSize({ width: 1_440, height: 900 });
    await openBench(page, E7_CONFIG);
    await scrollToOrd(page, 1_000);
    await atRest(page);
    await expectWrapsPast100(page);
    for (let step = 0; step < 5; step += 1) {
      await wheel(page, 600);
      await atRest(page);
      await expectWrapsPast100(page);
    }
    for (let i = 0; i < 80; i += 1) {
      await wheel(page, 2_000);
      await page.waitForTimeout(50);
    }
    await atRest(page);
    await expectWrapsPast100(page);
  });
});

/** `rgb(r, g, b)` of a `#RRGGBB` token, as computed styles print it. */
function rgb(hex: string): string {
  const b = (i: number): number => parseInt(hex.slice(i, i + 2), 16);
  return `rgb(${String(b(1))}, ${String(b(3))}, ${String(b(5))})`;
}

// e2e:log-tags (#282 Part 2a §4.7; VIZ-067 kept, VL-009): 24 px rows with a tinted level tag.
test('e2e:log-tags', async ({ page }) => {
  await open(page, LOGS_RESULT);
  const row = page.locator('[data-log-row][data-level="error"]').first();
  await expect(row).toBeVisible();
  expect((await row.boundingBox())?.height).toBe(24);
  const tag = row.locator('[data-log-glyph]');
  await expect(tag).toHaveText('ERR');
  const s = await tag.evaluate((e) => {
    const c = getComputedStyle(e);
    const b = getComputedStyle(e, '::before');
    return {
      radius: c.borderTopLeftRadius,
      colour: c.color,
      tint: b.backgroundColor,
      a: b.opacity,
    };
  });
  expect(s.radius).toBe('3px');
  expect(s.colour).toBe(rgb(colour.dark.text));
  expect(s.tint).toBe(rgb(colour.dark['level-error']));
  expect(s.a).toBe('0.18');
  const scroller = page.locator('[data-log-row]').first().locator('xpath=../..');
  expect(await scroller.evaluate((e) => getComputedStyle(e).borderTopWidth)).toBe('0px');
  await page.emulateMedia({ forcedColors: 'active' });
  if (await page.evaluate(() => matchMedia('(forced-colors: active)').matches)) {
    expect(await tag.evaluate((e) => getComputedStyle(e).borderTopColor)).not.toBe(
      'rgba(0, 0, 0, 0)',
    );
    expect(await tag.evaluate((e) => getComputedStyle(e).borderTopStyle)).toBe('solid');
  }
});

// e2e:log-filter (#288; PRF-020): Filter lines over 10⁶ held lines narrows them client-side in
// time slices (typing never waits on one long scan), the count is announced politely, and
// clearing shows the unfiltered list at the reader's position.
test('e2e:log-filter', async ({ page }) => {
  test.setTimeout(300_000);
  await openBench(page, { latencyMs: 0 }, 240_000);
  await scrollToOrd(page, 5_000);
  await atRest(page);
  const before = await topRow(page);
  const field = page.getByRole('searchbox', { name: 'Filter lines' });
  const control = page.locator('[data-log-filter]');
  const box = await control.boundingBox();
  expect(box?.height).toBe(size.control);
  expect(await control.evaluate((e) => getComputedStyle(e).borderTopLeftRadius)).toBe('6px');
  // The longest gap between animation frames while the scan runs.
  await page.evaluate(() => {
    const w = window as unknown as { __gap: number; __gapStop: boolean };
    w.__gap = 0;
    w.__gapStop = false;
    let last = performance.now();
    const tick = (now: number) => {
      w.__gap = Math.max(w.__gap, now - last);
      last = now;
      if (!w.__gapStop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await field.fill('SYNTH LINE 4242');
  const count = page.locator('[data-log-filter-count]');
  await expect(count).toHaveText('111 of 1,000,000', { timeout: 30_000 });
  await expect(count).not.toHaveAttribute('data-scanning');
  const gap = await page.evaluate(() => {
    const w = window as unknown as { __gap: number; __gapStop: boolean };
    w.__gapStop = true;
    return w.__gap;
  });
  test.info().annotations.push({ type: 'longest frame gap (ms)', description: gap.toFixed(1) });
  expect(gap, 'the scan yields between slices').toBeLessThan(250);
  const lines = page.locator('[data-log-filtered] [data-log-row] [data-log-line]');
  await expect(lines.first()).toContainText('synth line 4242');
  for (const l of await lines.allTextContents()) expect(l).toMatch(/^synth line 4242/);
  await expect(page.locator('[data-log-filter-live]')).toHaveText(
    '111 of 1,000,000 loaded lines match',
  );
  // The unfiltered list is hidden and inert, not unmounted.
  await expect(page.locator('[data-log-scroller=""]')).toHaveAttribute('inert', '');
  await page.getByRole('button', { name: 'Clear filter' }).click();
  await expect(page.locator('[data-log-filtered]')).toHaveCount(0);
  await expect(field).toHaveValue('');
  expect(await topRow(page)).toEqual(before);
  // Esc clears from the keyboard; focus stays in the field.
  await field.fill('line 7');
  await expect(page.locator('[data-log-filtered]')).toHaveCount(1);
  await field.press('Escape');
  await expect(field).toHaveValue('');
  await expect(field).toBeFocused();
});

// e2e:log-minimap (T26 §10; T26-001 to T26-005, SRF-036, PRF-020): over 10⁶ held lines with errors
// dense at 70–72 %, a drag on the minimap to its longest band puts the top row in that band, the
// frames keep coming while it drags, Next error reaches the band, and Minimap off removes the
// column.
test('e2e:log-minimap', async ({ page }) => {
  test.setTimeout(300_000);
  await openBench(page, { latencyMs: 0, errors: 'band' }, 240_000);
  const column = page.locator('[data-log-minimap]');
  const strip = page.locator('[data-log-minimap-strip]');
  const canvas = page.locator('[data-log-minimap-canvas]');
  await expect(canvas).toHaveAttribute('data-draw-ms', /\d/);
  expect((await column.boundingBox())?.width).toBe(size['log-minimap']);
  const track = page.locator('[data-log-minimap-track]');
  expect((await track.boundingBox())?.width).toBe(12);
  expect(await track.evaluate((e) => getComputedStyle(e).borderTopLeftRadius)).toBe('3px');
  const drawMs = Number(await canvas.getAttribute('data-draw-ms'));
  const s = await strip.boundingBox();
  if (s === null) throw new Error('no strip');
  const x = s.x + s.width / 2;
  // The longest frame gap while dragging for about 2 s.
  await page.evaluate(() => {
    const w = window as unknown as { __gap: number; __gapStop: boolean };
    w.__gap = 0;
    w.__gapStop = false;
    let last = performance.now();
    const tick = (now: number) => {
      w.__gap = Math.max(w.__gap, now - last);
      last = now;
      if (!w.__gapStop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  // A press on the box (at the top, at least 4 px high) keeps the pointer's offset in it.
  await page.mouse.move(x, s.y + 2);
  await page.mouse.down();
  const to = s.y + 2 + s.height * 0.71;
  for (let i = 1; i <= 40; i += 1) {
    await page.mouse.move(x, s.y + 2 + ((to - s.y - 2) * i) / 40);
    await page.waitForTimeout(50);
  }
  await page.mouse.up();
  const gap = await page.evaluate(() => {
    const w = window as unknown as { __gap: number; __gapStop: boolean };
    w.__gapStop = true;
    return w.__gap;
  });
  test
    .info()
    .annotations.push(
      { type: 'longest frame gap while dragging (ms)', description: gap.toFixed(1) },
      { type: 'minimap redraw (ms)', description: drawMs.toFixed(2) },
    );
  expect(gap, 'the drag jumps at most once per frame').toBeLessThan(250);
  await atRest(page);
  const top = await topRow(page);
  expect(top?.ord ?? -1).toBeGreaterThanOrEqual(700_000);
  expect(top?.ord ?? -1).toBeLessThan(720_000);

  // Next error from before the band brings its first error to the second row.
  await scrollToOrd(page, 680_000);
  await atRest(page);
  const next = page.getByRole('button', { name: 'Next error' });
  await next.focus();
  await page.keyboard.press('Enter');
  await atRest(page);
  await expect.poll(async () => (await topRow(page))?.ord).toBe(699_999);
  await expect(next).toBeFocused();
  await expect(page.locator('[data-log-filter-live]')).toHaveText(
    /^Error 15 of 10,020 loaded lines, \d{2}:\d{2}:\d{2}\.\d{3}$/,
  );

  // Minimap off removes the column.
  await page.getByRole('button', { name: 'Display' }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Minimap' }).click();
  await expect(column).toHaveCount(0);
});

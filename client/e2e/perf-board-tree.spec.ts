/**
 * `perf:board-tree` (#877; the trace check of T05 §4.3, as `bench:rooms-long-tasks`): with 1,000
 * boards in 100 folders, all open, opening and closing a folder and moving the focus make no task
 * over 50 ms wall with over 16 ms of thread time; nor does typing in the filter (#877 part 2), with a
 * letter that is in every name, and clearing it. Chromium only.
 */
import { expect, test } from '@playwright/test';
import { longTasks, type TraceEvent } from '../scripts/longTasks.ts';
import { item, menu, openTree, rowOf, seedTree } from './boardTreeKit.ts';

// The runner's own recording copies all 1,100 rows at every input, on the page's main thread: its tasks
// (20 to 70 ms) would be measured, not the tree's.
test.use({ trace: 'off' });

test('perf:board-tree 1,000 boards in 100 folders', async ({ page, browser }, info) => {
  test.setTimeout(120_000);
  const uids = Array.from({ length: 100 }, (_, i) => `f-${String(i)}`);
  await seedTree(
    page,
    {
      folders: uids.map((uid, i) => [uid, `Folder ${String(i).padStart(3, '0')}`]),
      boards: Array.from({ length: 1000 }, (_, i) => [
        `b-${String(i)}`,
        `Board ${String(i).padStart(4, '0')}`,
        `f-${String(i % 100)}`,
      ]),
    },
    uids,
  );
  await openTree(page, '/t/demo/admin');
  await expect(item(page, 'Folder 099')).toHaveCount(1);
  await page.waitForTimeout(1000);
  // The pointer itself: a locator's own search over 1,100 rows would be in the trace.
  const box = await rowOf(page, 'Folder 001').boundingBox();
  if (box === null) throw new Error('no row');
  await browser.startTracing(page, {
    categories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'blink.user_timing'],
  });
  for (let i = 0; i < 4; i++) {
    await page.mouse.click(box.x + 60, box.y + box.height / 2);
    await page.waitForTimeout(350);
  }
  for (let i = 0; i < 20; i++) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('End');
  await page.keyboard.press('Home');
  const trace = JSON.parse(String(await browser.stopTracing())) as { traceEvents: TraceEvent[] };
  const r = longTasks(trace.traceEvents);
  info.annotations.push({
    type: 'perf:board-tree',
    description: `worst ${r.worstMs.toFixed(1)} ms, ${String(r.over16)} over 16 ms, ${String(r.ciOver)} over the check`,
  });
  console.log(`perf:board-tree worst ${r.worstMs.toFixed(1)} ms, over 16 ms ${String(r.over16)}`);
  expect(r.clicks).toBeGreaterThanOrEqual(4);
  expect(r.keydowns).toBeGreaterThanOrEqual(20);
  expect(r.ciOver, JSON.stringify(r.tasks)).toBe(0);
});

test('perf:board-tree-filter 600 boards in 60 closed folders', async ({ page, browser }, info) => {
  test.setTimeout(120_000);
  await seedTree(page, {
    folders: Array.from({ length: 60 }, (_, i) => [`f-${String(i)}`, `Folder ${String(i)}`]),
    boards: Array.from({ length: 600 }, (_, i) => [
      `b-${String(i)}`,
      `Board ${String(i)}`,
      `f-${String(i % 60)}`,
    ]),
  });
  await openTree(page, '/t/demo/admin');
  await page.waitForTimeout(1000);
  await menu(page).getByRole('button', { name: 'Filter boards' }).click();
  await browser.startTracing(page, {
    categories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'blink.user_timing'],
  });
  await page.keyboard.type('board 59', { delay: 120 });
  await page.waitForTimeout(300);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  const trace = JSON.parse(String(await browser.stopTracing())) as { traceEvents: TraceEvent[] };
  const r = longTasks(trace.traceEvents);
  info.annotations.push({
    type: 'perf:board-tree-filter',
    description: `worst ${r.worstMs.toFixed(1)} ms, ${String(r.over16)} over 16 ms, ${String(r.ciOver)} over the check`,
  });
  console.log(
    `perf:board-tree-filter worst ${r.worstMs.toFixed(1)} ms, over 16 ms ${String(r.over16)}`,
  );
  expect(r.keydowns).toBeGreaterThanOrEqual(9);
  expect(r.ciOver, JSON.stringify(r.tasks)).toBe(0);
});

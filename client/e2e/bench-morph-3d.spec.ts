/**
 * `bench:morph-3d` and the Part 1 legs of `bench:input-photon` and `bench:long-tasks` (#69 Part 1,
 * plan §5; T27 §7, PRF-003, PRF-004, PRF-005), report only, in the engine config's `bench` project
 * on the probe build (`__dashTest`):
 *
 * - the gallery's `line-2000` entry (2 000 lanes) morphs in and out: its length (≤ 300 ms), the
 *   animation frames' rate during it (≥ 55 fps p50) and the renderer's uploads during it (0);
 * - a line panel (`line-multi`): pointer pans and hovers, each from its event to the `drawn` of the
 *   frame that consumed it (median ≤ 1 frame, p99 ≤ 2), and the main thread's long tasks (> 16 ms)
 *   during them (0);
 * - #410: a filled smooth page (`&styles=1`, `line-fill-gradient`) morphs in and out four times:
 *   its fill geometry is uploaded once, with the first 3D layer, and no later morph uploads any;
 *   leaving 3D uploads no values, entering it at most the lanes' smooth curve;
 * - #410 part 2: the bars and points pages (`line-bars`, `line-points`) morph in and out four
 *   times each: their marks (boxes, sprites) are uploaded once, with the first 3D layer, and no
 *   later morph uploads any; no morph uploads values beyond the lanes' strokeless chunk on entry.
 *
 * The results go to `test-results/bench/morph-3d.json`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { open } from './helpers.ts';
import { SET_3D, button3d, chart, frameIdOf, type TestHooks } from './view3d.ts';

const FRAME_MS = 1000 / 60;

const quantile = (xs: number[], q: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? NaN;
};

const counters = (page: Page, f: string) =>
  page.evaluate(
    (frame) => (window as unknown as { __dashTest: TestHooks }).__dashTest.counters(frame),
    f,
  );

async function rafIntervals(page: Page, ms: number): Promise<number[]> {
  return page.evaluate(
    (dur) =>
      new Promise<number[]>((resolve) => {
        const out: number[] = [];
        let last = performance.now();
        const end = last + dur;
        const tick = (t: number): void => {
          out.push(t - last);
          last = t;
          if (t < end) requestAnimationFrame(tick);
          else resolve(out);
        };
        requestAnimationFrame(tick);
      }),
    ms,
  );
}

test('bench:morph-3d, bench:input-photon, bench:long-tasks (Part 1, report only)', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'bench', 'the bench project');
  test.setTimeout(10 * 60_000);
  await open(page, `${SET_3D}&engine=wasm`);
  await page.waitForFunction(() => '__dashTest' in window);
  await expect(chart(page, 'line-2000')).toHaveAttribute('data-view3d', '2d');
  const f = await frameIdOf(page, 'line-2000');
  // The frame renders (and has counters) once in view: 2 000 lanes on the software rasteriser can
  // take a while on a loaded host.
  await chart(page, 'line-2000').scrollIntoViewIfNeeded();
  await expect.poll(async () => counters(page, f), { timeout: 60_000 }).not.toBeNull();
  const morphs: { ms: number; fpsP50: number; uploads: number }[] = [];
  for (let k = 0; k < 4; k++) {
    const before = await counters(page, f);
    const t0 = Date.now();
    const intervals = rafIntervals(page, 360);
    await button3d(page, 'line-2000').click();
    await expect(chart(page, 'line-2000')).toHaveAttribute('data-view-p', k % 2 === 0 ? '1' : '0');
    const ms = Date.now() - t0;
    const fps = 1000 / quantile(await intervals, 0.5);
    const after = await counters(page, f);
    const uploads =
      after.valueEncodes - before.valueEncodes + (after.valueSlices - before.valueSlices);
    morphs.push({ ms, fpsP50: fps, uploads });
  }
  const g = await frameIdOf(page, 'line-multi');
  await chart(page, 'line-multi').scrollIntoViewIfNeeded();
  const box = await chart(page, 'line-multi').boundingBox();
  if (box === null) throw new Error('no box');
  await page.evaluate(() => {
    const w = window as unknown as { __long: number[] };
    w.__long = [];
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) if (e.duration > 16) w.__long.push(e.duration);
    }).observe({ type: 'long-animation-frame', buffered: false });
  });
  const latencies: number[] = [];
  for (let k = 0; k < 40; k++) {
    const x = box.x + box.width * (0.2 + 0.6 * (k / 40));
    const y = box.y + box.height / 2;
    const at = await page.evaluate(() => performance.now());
    const drawn = page.evaluate(
      (frame) => (window as unknown as { __dashTest: TestHooks }).__dashTest.nextDrawn(frame),
      g,
    );
    await page.mouse.move(x, y);
    latencies.push(((await drawn) - at) / FRAME_MS);
  }
  const long = await page.evaluate(() => (window as unknown as { __long: number[] }).__long);
  // #410: the filled page.
  await open(page, `${SET_3D}&styles=1&engine=wasm`);
  await page.waitForFunction(() => '__dashTest' in window);
  const fid = await frameIdOf(page, 'line-fill-gradient');
  await chart(page, 'line-fill-gradient').scrollIntoViewIfNeeded();
  await expect.poll(async () => counters(page, fid), { timeout: 60_000 }).not.toBeNull();
  const filled: { ms: number; uploads: number; fillBytes: number }[] = [];
  for (let k = 0; k < 4; k++) {
    const before = await counters(page, fid);
    const t0 = Date.now();
    await button3d(page, 'line-fill-gradient').click();
    await expect(chart(page, 'line-fill-gradient')).toHaveAttribute(
      'data-view-p',
      k % 2 === 0 ? '1' : '0',
    );
    const after = await counters(page, fid);
    filled.push({
      ms: Date.now() - t0,
      uploads: after.valueEncodes - before.valueEncodes + (after.valueSlices - before.valueSlices),
      fillBytes: after.fillBytes - before.fillBytes,
    });
  }
  // #410 part 2: the bars and points pages.
  const marked: { id: string; ms: number; uploads: number; marksBytes: number }[] = [];
  for (const id of ['line-bars', 'line-points']) {
    const mid = await frameIdOf(page, id);
    await chart(page, id).scrollIntoViewIfNeeded();
    await expect.poll(async () => counters(page, mid), { timeout: 60_000 }).not.toBeNull();
    for (let k = 0; k < 4; k++) {
      const before = await counters(page, mid);
      const t0 = Date.now();
      await button3d(page, id).click();
      await expect(chart(page, id)).toHaveAttribute('data-view-p', k % 2 === 0 ? '1' : '0');
      const after = await counters(page, mid);
      marked.push({
        id,
        ms: Date.now() - t0,
        uploads:
          after.valueEncodes - before.valueEncodes + (after.valueSlices - before.valueSlices),
        marksBytes: after.marksBytes - before.marksBytes,
      });
    }
  }
  const result = {
    morph: morphs,
    filledMorph: filled,
    marksMorph: marked,
    inputPhoton: { medianFrames: quantile(latencies, 0.5), p99Frames: quantile(latencies, 0.99) },
    longTasks: long.length,
  };
  mkdirSync('test-results/bench', { recursive: true });
  writeFileSync('test-results/bench/morph-3d.json', JSON.stringify(result, null, 2));
  console.log(`bench:morph-3d ${JSON.stringify(result)}`);
  for (const m of morphs) {
    expect.soft(m.ms, 'morph length').toBeLessThanOrEqual(300 + 100);
    expect.soft(m.fpsP50, 'fps p50').toBeGreaterThanOrEqual(55);
    expect.soft(m.uploads, 'uploads during the morph').toBe(0);
  }
  for (const [k, m] of filled.entries()) {
    // Out of 3D nothing is uploaded. Into it, the lanes' smooth curve (the 2D view never draws it,
    // so it leaves with the 3D layer) is one value upload; the fill geometry is uploaded with the
    // first 3D layer only.
    if (k % 2 === 1) expect.soft(m.uploads, 'value uploads leaving 3D').toBe(0);
    else expect.soft(m.uploads, 'value uploads entering 3D').toBeLessThanOrEqual(1);
    if (k > 0) expect.soft(m.fillBytes, 'fill geometry uploads during the morph').toBe(0);
  }
  for (const [k, m] of marked.entries()) {
    // The marks are uploaded with each page's first 3D layer only. Leaving 3D uploads no values;
    // entering it at most the lanes' strokeless chunk (it leaves with the 3D layer).
    if (k % 4 === 0) expect.soft(m.marksBytes, `${m.id}: marks uploaded`).toBeGreaterThan(0);
    else expect.soft(m.marksBytes, `${m.id}: marks uploads during the morph`).toBe(0);
    if (k % 2 === 1) expect.soft(m.uploads, `${m.id}: value uploads leaving 3D`).toBe(0);
    else expect.soft(m.uploads, `${m.id}: value uploads entering 3D`).toBeLessThanOrEqual(1);
  }
});

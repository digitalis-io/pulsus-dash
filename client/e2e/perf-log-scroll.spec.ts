/**
 * `bench:log-scroll` (plan #66 Part B, B.3; PRF-020, PRF-001, PRF-003, PRF-004, PRF-005; Chromium
 * only, stub build): the log stream on the dev-only harness holding 10⁶ synthetic entries.
 *
 * Phases: 0 ready (10⁶ held); 1 vsync calibrated at rest; 2 the same gesture on a static control
 * scroller (the browser's floor); 3 a 30 000 px scripted fling in the middle; 4 a fling across the
 * buffer end that loads, renders and evicts a page, the window running to 1 s after it lands;
 * 5 the sweep (below); 6 the trace of phases 3 and 4: long tasks between the `bench:start` and `bench:end` marks and the `EventLatency`
 * durations of the list's input (`LIST_INPUT_TYPES`: from #379 the list moves itself, so its wheels
 * are `MOUSE_WHEEL` events; input to presentation, the PRF-003 proxy: photons are not observable).
 * `inputToRaf` is always reported beside it: for each wheel event the list applied, the time from
 * its `timeStamp` to the start of the frame that applied it (a proxy with no raster or present).
 *
 * Always: held at the cap, the load made, `ciOver` 0, at least 50 presentation samples, else at
 * least 50 `inputToRaf` samples (the source is recorded). Without presentation samples PRF-003 and
 * PRF-004 are a `warning` ("no presentation samples"), and fail as unverified under the gate. With
 * `LOG_BENCH_GATE=enforce` (the reference lab and the local D13 proofs), unrounded against the
 * calibrated vsync interval: fling median ≤ 1 vsync at ≥ 60 Hz, crossing ≤ 2 vsyncs, `EventLatency`
 * median ≤ 1 and p99 ≤ 2 vsyncs, no task over 16 ms; otherwise each breach is a `warning`.
 *
 * From #380 (T26-069) phase 5 is the **sweep**, in its own trace between `sweep:start` and
 * `sweep:end`: wheel flings (the same gesture) from 1 000 rows before ordinals 200 000, 400 000,
 * 600 000 and 800 000, then with Display › Minimap off a 3 s drag of the scrollbar thumb from the
 * first row to the last. An in-page recorder samples each frame's input, top row and ends
 * (`scripts/logScrollSweep.ts`), so the count of **stalls** (a frame during input in which the list
 * could move but does not) also runs on a build with slices (the D13 proof). Each loop frame's
 * script (input, layout, pool update) is annotated. Always: each fling and the drag start where
 * they should, and 0 stalls. The lab criteria (the sweep's interval median ≤ 1 vsync at ≥ 60 Hz,
 * `EventLatency` median ≤ 1 and p99 ≤ 2 vsyncs, no task over 16 ms between its marks) are
 * `warning`s in both modes, also under `LOG_BENCH_GATE=enforce`, until the reference lab (#136).
 *
 * From #370 (T26-011) a second fling: the harness's `log-json` lines (JSON, logfmt and plain in
 * turn) at 10⁶ held with the minimap and Prettify JSON on, so every third row is a measured,
 * printed row; the same fling, the same always checks and lab criteria (`bench-log-scroll-pretty.json`).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type CDPSession, type Page, type TestInfo } from '@playwright/test';
import { eventLatencies, LIST_INPUT_TYPES, SCROLL_UPDATE_TYPES } from '../scripts/eventLatency.ts';
import { longTasks, type TraceEvent } from '../scripts/longTasks.ts';
import {
  inputFrames,
  percentile,
  quantiles,
  sampleGaps,
  stalls,
  type DragRange,
  type SweepSample,
} from '../scripts/logScrollSweep.ts';
import {
  atRest,
  centre,
  frames,
  markFrames,
  openBench,
  scrollToOrd,
  state,
  topRow,
  type FrameRecord,
} from './logStreamBench.ts';

const enforce = process.env['LOG_BENCH_GATE'] === 'enforce';
/** Floating-point noise of rAF timestamps (ms): equal frame intervals compare equal. Not rounding. */
const EPS = 1e-6;
const CATEGORIES = [
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'blink.user_timing',
  'cc',
  'benchmark',
  'input',
  'input.scrolling',
];

/** The sweep (#380, T26-069): flings from 1 000 rows before these ordinals, and the drag's time. */
const SWEEP_ORDS = [200_000, 400_000, 600_000, 800_000];
const DRAG_MS = 3_000;
/** How far from its ordinal (rows) a fling may start after the jump to it. */
const START_ROWS = 2;
/** How long a sweep recorder waits for its pre-input baseline (ms). */
const BASELINE_MS = 2_000;

declare global {
  interface Window {
    __frames?: number[];
    __recording?: boolean;
    __sweep?: {
      on: boolean;
      wheel: number;
      y: number;
      pointer: number;
      samples: SweepSample[];
      flush?: () => void;
    };
  }
}

const median = (xs: readonly number[]) => percentile(xs, 50);
const intervals = (ts: readonly number[]) => ts.slice(1).map((t, i) => t - (ts[i] ?? t));

/** ms from each applied wheel event's `timeStamp` to the frame that applied it (#379). */
const inputToRafOf = (fs: readonly FrameRecord[]): number[] =>
  fs.flatMap((f) => f.wheelTs.map((ts) => f.t - ts));

const summary = (xs: readonly number[]) => ({
  samples: xs.length,
  medianMs: median(xs),
  p99Ms: percentile(xs, 99),
});

/** The always check on latency samples, and PRF-003/004 on the presentation samples (#379). */
function latencyChecks(
  info: TestInfo,
  presentation: readonly number[],
  proxy: readonly number[],
  vsyncMs: number,
  what: string,
  /** `warn` (the sweep, #380): the sample count and every criterion are warnings only. */
  lab: Lab = 'gate',
): void {
  const source = presentation.length >= 50 ? 'presentation' : 'inputToRaf';
  info.annotations.push({ type: `latency source${what}`, description: source });
  const n = source === 'presentation' ? presentation.length : proxy.length;
  if (lab === 'gate') expect.soft(n, `latency samples (${source})`).toBeGreaterThanOrEqual(50);
  else check(info, n >= 50, `${String(n)} latency samples (${source}) ≥ 50${what}`, lab);
  if (presentation.length === 0) {
    if (enforce && lab === 'gate') {
      expect.soft(false, `PRF-003/PRF-004 unverified: no presentation samples${what}`).toBe(true);
    } else {
      info.annotations.push({
        type: 'warning',
        description: `PRF-003/PRF-004: no presentation samples${what}`,
      });
    }
    return;
  }
  check(
    info,
    median(presentation) <= vsyncMs + EPS,
    `PRF-003: EventLatency median ${median(presentation).toFixed(2)} ms ≤ 1 vsync${what}`,
    lab,
  );
  check(
    info,
    percentile(presentation, 99) <= 2 * vsyncMs + EPS,
    `PRF-004: EventLatency p99 ${percentile(presentation, 99).toFixed(2)} ms ≤ 2 vsyncs${what}`,
    lab,
  );
}

async function recorder(page: Page, on: boolean): Promise<number[]> {
  return page.evaluate((start) => {
    if (start) {
      window.__frames = [];
      window.__recording = true;
      const tick = (t: number) => {
        if (window.__recording !== true) return;
        window.__frames?.push(t);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      return [];
    }
    window.__recording = false;
    return window.__frames ?? [];
  }, on);
}

/** Starts the sweep's in-page recorder (`y0`: the pointer's y now); resolves true once its first
 *  sample, the pre-input baseline, is recorded (delivered, a row shown, no input in its frame;
 *  frames before it are dropped), false if none within `BASELINE_MS`. Once a frame, in two phases:
 *  its rAF callback takes the wheel `deltaY` and the `pointermove`s since the last frame and the
 *  pointer's y (the input the frame's callbacks apply), then a `ResizeObserver` on a 1 px probe it
 *  resizes, which runs after every rAF callback and the layout of that frame, reads the top row and
 *  whether the first or last held row is in view: the position the frame's input produced,
 *  whatever order the rAF callbacks ran in. Only the harness's `topRow` and `state` and the rows'
 *  `data-ord`, so it reads a build with slices too (#380). */
async function startSweep(page: Page, y0 = 0): Promise<boolean> {
  return page.evaluate(
    ({ y, baselineMs }) => {
      const w: NonNullable<Window['__sweep']> = { on: true, wheel: 0, y, pointer: 0, samples: [] };
      window.__sweep = w;
      const onWheel = (e: WheelEvent): void => {
        w.wheel += e.deltaY;
      };
      const onMove = (e: PointerEvent): void => {
        w.y = e.clientY;
        w.pointer += 1;
      };
      const opts = { capture: true, passive: true };
      addEventListener('wheel', onWheel, opts);
      addEventListener('pointermove', onMove, opts);
      const probe = document.createElement('div');
      probe.style.cssText =
        'position:fixed;left:0;top:0;width:1px;height:1px;visibility:hidden;pointer-events:none';
      document.body.append(probe);
      let based = false;
      let baseline: (ok: boolean) => void = () => undefined;
      const done = new Promise<boolean>((resolve) => {
        baseline = resolve;
        setTimeout(() => {
          resolve(false);
        }, baselineMs);
      });
      /** Before the baseline, frames are dropped until one is a clean pre-input baseline. */
      const push = (x: SweepSample): void => {
        if (!based) {
          if (!x.observed || x.top === null || x.wheel !== 0 || x.pointer > 0) return;
          based = true;
          baseline(true);
        }
        w.samples.push(x);
      };
      let input: { frame: number; t: number; wheel: number; y: number; pointer: number } | null =
        null;
      let frame = 0;
      /** A frame whose position the probe's observer did not deliver: recorded as missing. */
      const undelivered = (): void => {
        if (input === null) return;
        push({ ...input, observed: false, top: null, canDown: true, canUp: true });
        input = null;
      };
      w.flush = undelivered;
      // Phase 2: after the frame's rAF callbacks and layout.
      const ro = new ResizeObserver(() => {
        if (input === null) return;
        const i = input;
        input = null;
        const b = window.__logStreamBench;
        const scroller =
          document.querySelector('[data-log-scroller="derived"]') ??
          document.querySelector('[data-log-scroller]');
        const s = b?.state();
        const top = b?.topRow() ?? null;
        const box = scroller?.getBoundingClientRect();
        const row = (ord: number) =>
          scroller?.querySelector(`[data-ord="${String(ord)}"]`)?.getBoundingClientRect();
        const last = s === undefined ? undefined : row(s.endOrd - 1);
        const first = s === undefined ? undefined : row(s.firstOrd);
        push({
          ...i,
          observed: true,
          top: top === null ? null : `${String(top.ord)}:${top.top.toFixed(3)}`,
          canDown: last === undefined || box === undefined || last.bottom > box.bottom + 0.5,
          canUp: first === undefined || box === undefined || first.top < box.top - 0.5,
        });
      });
      ro.observe(probe);
      let wide = false;
      // Phase 1: the frame's input.
      const tick = (t: number): void => {
        undelivered();
        if (!w.on) {
          removeEventListener('wheel', onWheel, opts);
          removeEventListener('pointermove', onMove, opts);
          ro.disconnect();
          probe.remove();
          return;
        }
        input = { frame, t, wheel: w.wheel, y: w.y, pointer: w.pointer };
        frame += 1;
        w.wheel = 0;
        w.pointer = 0;
        wide = !wide;
        probe.style.width = wide ? '2px' : '1px';
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      return done;
    },
    { y: y0, baselineMs: BASELINE_MS },
  );
}

/** Stops the sweep's recorder and returns its samples (from the baseline). */
async function stopSweep(page: Page): Promise<SweepSample[]> {
  return page.evaluate(() => {
    const w = window.__sweep;
    if (w === undefined) return [];
    w.on = false;
    // A frame still waiting for its position at the stop is missing too.
    w.flush?.();
    return w.samples;
  });
}

/** Resolves after `n` animation frames. */
const afterFrames = (page: Page, n: number): Promise<void> =>
  page.evaluate(
    (k) =>
      new Promise<void>((resolve) => {
        let left = k;
        const tick = (): void => {
          left -= 1;
          if (left <= 0) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    n,
  );

async function gesture(
  page: Page,
  cdp: CDPSession,
  selector = '[data-log-scroller]',
): Promise<void> {
  const c = await centre(page, selector);
  await cdp.send('Input.synthesizeScrollGesture', {
    x: c.x,
    y: c.y,
    yDistance: -30_000,
    speed: 6_000,
    gestureSourceType: 'mouse',
  });
}

/** Records a trace of `act` and returns its events. */
async function traced(page: Page, act: () => Promise<void>): Promise<TraceEvent[]> {
  const browser = page.context().browser();
  if (browser === null) throw new Error('no browser');
  await browser.startTracing(page, { categories: CATEGORIES });
  await act();
  return (JSON.parse(String(await browser.stopTracing())) as { traceEvents: TraceEvent[] })
    .traceEvents;
}

/** How a lab criterion is held: `gate` fails under `LOG_BENCH_GATE=enforce` and warns otherwise;
 *  `warn` (the sweep's, #380) warns in both modes until the reference lab (#136) exists. */
type Lab = 'gate' | 'warn';

function check(info: TestInfo, ok: boolean, what: string, lab: Lab = 'gate'): void {
  // Soft: every threshold is observed on its own, also when another one fails (D13).
  if (enforce && lab === 'gate') expect.soft(ok, what).toBe(true);
  else if (!ok)
    info.annotations.push({
      type: 'warning',
      description:
        lab === 'gate'
          ? `${what} (lab gate: LOG_BENCH_GATE=enforce)`
          : `${what} (a warning until the reference lab, #136)`,
    });
}

test('bench:log-scroll (functional always; lab thresholds with LOG_BENCH_GATE=enforce)', async ({
  page,
}, info) => {
  test.setTimeout(600_000);
  const cdp = await page.context().newCDPSession(page);

  // 0 ready.
  // The harness's default config (B.2): 10⁶ of 2 × 10⁶ entries, MAX_ENTRIES, 50 ms latency.
  await openBench(page, {}, 300_000);
  const ready = await state(page);
  expect(ready.held).toBe(1_000_000);
  expect(ready.firstOrd).toBe(0);

  // 1 calibrate.
  await scrollToOrd(page, 500_000);
  await atRest(page);
  await recorder(page, true);
  await page.waitForFunction(() => (window.__frames?.length ?? 0) >= 121, undefined, {
    timeout: 30_000,
  });
  const vsyncMs = median(intervals(await recorder(page, false)));
  expect(1000 / vsyncMs, `display rate (vsync ${vsyncMs.toFixed(2)} ms)`).toBeGreaterThanOrEqual(
    59,
  );

  // 2 control.
  await page.evaluate(() => {
    window.__logStreamBench?.showControl(true);
  });
  const controlEvents = await traced(page, () => gesture(page, cdp, '[data-log-control]'));
  const control = eventLatencies(controlEvents, { types: SCROLL_UPDATE_TYPES });
  await page.evaluate(() => {
    window.__logStreamBench?.showControl(false);
  });
  await scrollToOrd(page, 500_000);
  await atRest(page);

  let fling: number[] = [];
  let crossing: number[] = [];
  let calls = 0;
  let listFrames: FrameRecord[] = [];
  const events = await traced(page, async () => {
    // 3 fling.
    await page.evaluate(() => performance.mark('bench:start'));
    await markFrames(page);
    await recorder(page, true);
    await gesture(page, cdp);
    fling = intervals(await recorder(page, false));

    // 4 crossing.
    await scrollToOrd(page, 997_500);
    await atRest(page);
    const calls0 = (await state(page)).calls;
    const endOrd0 = (await state(page)).endOrd;
    await recorder(page, true);
    await gesture(page, cdp);
    await page.waitForFunction(
      (e) => {
        const s = window.__logStreamBench?.state();
        return s !== undefined && s.tail === 'idle' && s.endOrd > e;
      },
      endOrd0,
      { timeout: 30_000, polling: 'raf' },
    );
    const landedAt = await page.evaluate(() => performance.now());
    await page.waitForFunction((t) => performance.now() >= t + 1000, landedAt, {
      polling: 'raf',
    });
    const rafs = await recorder(page, false);
    const until = landedAt + 2 * vsyncMs;
    crossing = intervals(rafs.filter((t) => t <= until));
    await page.evaluate(() => performance.mark('bench:end'));
    listFrames = await frames(page);
    const s = await state(page);
    calls = s.calls - calls0;
    expect.soft(calls, 'the crossing made a request').toBeGreaterThan(0);
    expect.soft(s.endOrd - s.firstOrd, 'held after the crossing').toBe(1_000_000);
    expect.soft(s.firstOrd, 'a head page evicted').toBeGreaterThanOrEqual(1_000);
  });

  // 5 sweep (#380, T26-069): flings across the old slice ends, then a thumb drag over 10⁶ held.
  // Display › Minimap off first, outside the trace: the scrollbar column and its thumb (T26-065).
  await page.getByRole('button', { name: 'Display' }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Minimap' }).click();
  await page.keyboard.press('Escape');
  const sweepFlings: {
    from: number;
    to: number | null;
    frames: number;
    inputFrames: number;
    noBaseline: boolean;
    missing: number;
    nullTops: number;
    stalls: number;
  }[] = [];
  /** Every sample of each gesture, written beside the report (the evidence for a stall). */
  const sweepSamples: { gesture: string; samples: SweepSample[] }[] = [];
  const sweepIntervals: number[] = [];
  const sweepLoop: FrameRecord[] = [];
  let drag = {
    ran: false,
    frames: 0,
    inputFrames: 0,
    noBaseline: true,
    missing: 0,
    nullTops: 0,
    stalls: 0,
    reachedEnd: false,
  };
  const sweepEvents = await traced(page, async () => {
    await page.evaluate(() => performance.mark('sweep:start'));
    for (const ord of SWEEP_ORDS) {
      const from = ord - 1_000;
      await scrollToOrd(page, from);
      await atRest(page);
      // The fling starts where it should, before any input is recorded.
      const at = (await topRow(page))?.ord ?? -1;
      expect
        .soft(Math.abs(at - from), `the fling from ${String(from)} starts at row ${String(at)}`)
        .toBeLessThanOrEqual(START_ROWS);
      await markFrames(page);
      expect
        .soft(await startSweep(page), `fling from ${String(from)}: a pre-input baseline within 2 s`)
        .toBe(true);
      await recorder(page, true);
      await gesture(page, cdp);
      sweepIntervals.push(...intervals(await recorder(page, false)));
      await atRest(page);
      const samples = await stopSweep(page);
      sweepLoop.push(...(await frames(page)));
      const to = (await topRow(page))?.ord ?? null;
      const fling = {
        from,
        to,
        frames: samples.length,
        inputFrames: inputFrames(samples),
        ...sampleGaps(samples),
        stalls: stalls(samples),
      };
      sweepFlings.push(fling);
      sweepSamples.push({ gesture: `fling from ${String(from)}`, samples });
      expect
        .soft(fling.noBaseline, `fling from ${String(from)}: no pre-input baseline`)
        .toBe(false);
      expect
        .soft(fling.missing, `fling from ${String(from)}: frames with no position delivered`)
        .toBe(0);
      expect
        .soft(fling.nullTops, `fling from ${String(from)}: input frames with no row shown`)
        .toBe(0);
      expect
        .soft(fling.inputFrames, `input seen in the fling from ${String(from)}`)
        .toBeGreaterThan(0);
      expect.soft(to ?? 0, `the sweep's fling from ${String(from)} moved`).toBeGreaterThan(ord);
    }

    // The thumb from the first row to past the track's end in DRAG_MS: each move as soon as the
    // last one is dispatched (the thumb seeks at most once a frame).
    const firstOrd = (await state(page)).firstOrd;
    await scrollToOrd(page, firstOrd);
    await atRest(page);
    expect.soft((await topRow(page))?.ord, 'the drag starts at the first held row').toBe(firstOrd);
    const thumbAt = page.locator('[data-log-scrollbar-thumb]');
    await expect.soft(thumbAt, 'a scrollbar thumb to drag').toBeVisible();
    const thumb = (await thumbAt.count()) > 0 ? await thumbAt.boundingBox() : null;
    const track =
      thumb === null ? null : await page.locator('[data-log-scrollbar-track]').boundingBox();
    expect
      .soft(track?.height ?? 0, 'a scrollbar track with a height to drag along')
      .toBeGreaterThan(0);
    if (thumb !== null && track !== null && track.height > 0) {
      expect
        .soft(Math.abs(thumb.y - track.y), 'the thumb starts at the top of its track')
        .toBeLessThanOrEqual(1);
      const x = thumb.x + thumb.width / 2;
      const y0 = thumb.y + 2;
      const lo = track.y + (y0 - thumb.y);
      const range: DragRange = { lo, hi: lo + track.height - thumb.height };
      const to = track.y + track.height + 20;
      await page.mouse.move(x, y0);
      expect.soft(await startSweep(page, y0), 'drag: a pre-input baseline within 2 s').toBe(true);
      await recorder(page, true);
      await page.mouse.down();
      const t0 = Date.now();
      for (;;) {
        const p = Math.min(1, (Date.now() - t0) / DRAG_MS);
        await page.mouse.move(x, y0 + (to - y0) * p);
        if (p >= 1) break;
      }
      await page.mouse.up();
      sweepIntervals.push(...intervals(await recorder(page, false)));
      // Two frames more, so the last move's frame is sampled.
      await afterFrames(page, 2);
      const samples = await stopSweep(page);
      drag = {
        ran: true,
        frames: samples.length,
        inputFrames: inputFrames(samples, range),
        ...sampleGaps(samples, range),
        stalls: stalls(samples, range),
        reachedEnd: samples.some((x) => !x.canDown),
      };
      sweepSamples.push({ gesture: 'drag', samples });
      expect.soft(drag.noBaseline, 'drag: no pre-input baseline').toBe(false);
      expect.soft(drag.missing, 'drag: frames with no position delivered').toBe(0);
      expect.soft(drag.nullTops, 'drag: input frames with no row shown').toBe(0);
      expect.soft(drag.inputFrames, 'input seen in the drag').toBeGreaterThan(0);
      expect.soft(drag.reachedEnd, 'the drag reached the last row').toBe(true);
    }
    expect.soft(drag.ran, 'the drag ran').toBe(true);
    await page.evaluate(() => performance.mark('sweep:end'));
  });
  const sweepLt = longTasks(sweepEvents, {
    inputs: ['wheel', 'scroll', 'pointermove'],
    marks: { start: 'sweep:start', end: 'sweep:end' },
  });
  const sweepLatency = eventLatencies(sweepEvents, { types: LIST_INPUT_TYPES });
  const sweepInputToRaf = inputToRafOf(sweepLoop);
  const scriptMs = quantiles(sweepLoop.map((f) => f.scriptMs));
  const sweepStalls = sweepFlings.reduce((n, f) => n + f.stalls, 0) + drag.stalls;
  const parts = [...sweepFlings, drag];
  const sweep = {
    stalls: sweepStalls,
    noBaseline: parts.filter((x) => x.noBaseline).length,
    missing: parts.reduce((n, x) => n + x.missing, 0),
    nullTops: parts.reduce((n, x) => n + x.nullTops, 0),
    flings: sweepFlings,
    drag: { ms: DRAG_MS, ...drag },
    intervals: quantiles(sweepIntervals),
    scriptMs: { ...scriptMs, label: 'loop frame script: input, layout, pool update' },
    scriptMsP95: scriptMs.p95Ms,
    eventLatency: summary(sweepLatency),
    inputToRaf: summary(sweepInputToRaf),
    latencySource: sweepLatency.length >= 50 ? 'presentation' : 'inputToRaf',
    longTasks: sweepLt.over16,
    tasks: sweepLt.tasks.map((x) => [x.tsUs, Math.round(x.durMs * 10) / 10]),
    ciOver: sweepLt.ciOver,
    worstMs: sweepLt.worstMs,
    windowMs: sweepLt.windowMs,
  };

  // 6 trace.
  const lt = longTasks(events, {
    inputs: ['wheel', 'scroll'],
    marks: { start: 'bench:start', end: 'bench:end' },
  });
  // The same trace on #90's window (first to last input): a task after the last input is outside.
  const inputWindow = longTasks(events, { inputs: ['wheel', 'scroll'] });
  const latency = eventLatencies(events, { types: LIST_INPUT_TYPES });
  const inputToRaf = inputToRafOf(listFrames);
  const report = {
    held: ready.held,
    vsyncMs,
    control: { medianMs: median(control), p99Ms: percentile(control, 99) },
    fling: { frames: fling.length, medianMs: median(fling), maxMs: Math.max(0, ...fling) },
    crossing: { frames: crossing.length, maxMs: Math.max(0, ...crossing), calls },
    eventLatency: summary(latency),
    inputToRaf: { ...summary(inputToRaf), label: 'input to rAF (proxy: no raster or present)' },
    latencySource: latency.length >= 50 ? 'presentation' : 'inputToRaf',
    longTasks: lt.over16,
    longTasksInputWindow: inputWindow.over16,
    // Each task over 16 ms as [start in trace µs, wall ms], in each window.
    tasks: lt.tasks.map((x) => [x.tsUs, Math.round(x.durMs * 10) / 10]),
    tasksInputWindow: inputWindow.tasks.map((x) => [x.tsUs, Math.round(x.durMs * 10) / 10]),
    ciOver: lt.ciOver,
    worstMs: lt.worstMs,
    windowMs: lt.windowMs,
    sweep,
    mode: enforce ? 'enforce' : 'ci',
  };
  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/bench-log-scroll.json', `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(
    'test-results/bench-log-scroll-sweep-samples.json',
    `${JSON.stringify(sweepSamples)}\n`,
  );
  info.annotations.push({
    type: 'bench:log-scroll',
    description: `vsync ${vsyncMs.toFixed(2)} ms; fling median ${report.fling.medianMs.toFixed(2)} ms; crossing max ${report.crossing.maxMs.toFixed(2)} ms; EventLatency median ${report.eventLatency.medianMs.toFixed(2)} ms, p99 ${report.eventLatency.p99Ms.toFixed(2)} ms (${String(latency.length)} samples; control ${report.control.medianMs.toFixed(2)} / ${report.control.p99Ms.toFixed(2)} ms); input to rAF (proxy: no raster or present) median ${report.inputToRaf.medianMs.toFixed(2)} ms, p99 ${report.inputToRaf.p99Ms.toFixed(2)} ms (${String(inputToRaf.length)} samples); ${String(lt.over16)} tasks over 16 ms`,
  });
  info.annotations.push({
    type: 'bench:log-scroll sweep',
    description: `${String(sweepStalls)} stalls (flings ${sweepFlings.map((f) => String(f.stalls)).join(', ')}; drag ${drag.ran ? String(drag.stalls) : 'not run'}); intervals median ${sweep.intervals.p50Ms.toFixed(2)} ms, p99 ${sweep.intervals.p99Ms.toFixed(2)} ms, max ${sweep.intervals.maxMs.toFixed(2)} ms (${String(sweep.intervals.samples)}); script per loop frame median ${scriptMs.p50Ms.toFixed(2)} ms, p95 ${scriptMs.p95Ms.toFixed(2)} ms, max ${scriptMs.maxMs.toFixed(2)} ms (${String(scriptMs.samples)} frames); EventLatency median ${sweep.eventLatency.medianMs.toFixed(2)} ms, p99 ${sweep.eventLatency.p99Ms.toFixed(2)} ms (${String(sweepLatency.length)} samples); ${String(sweepLt.over16)} tasks over 16 ms`,
  });

  // Always (after the report, so a failing run still records its numbers).
  expect.soft((lt.counts['wheel'] ?? 0) + (lt.counts['scroll'] ?? 0), 'inputs').toBeGreaterThan(0);
  expect.soft(lt.ciOver, 'ciOver').toBe(0);
  latencyChecks(info, latency, inputToRaf, vsyncMs, '');

  check(
    info,
    report.fling.medianMs <= vsyncMs + EPS && vsyncMs <= 1000 / 60 + EPS,
    `PRF-001: fling median ${report.fling.medianMs.toFixed(2)} ms ≤ vsync ${vsyncMs.toFixed(2)} ms at ≥ 60 Hz`,
  );
  check(
    info,
    report.crossing.maxMs <= 2 * vsyncMs + EPS,
    `PRF-020: crossing max ${report.crossing.maxMs.toFixed(2)} ms ≤ 2 vsyncs`,
  );
  check(info, lt.over16 === 0, `PRF-005: ${String(lt.over16)} tasks over 16 ms between the marks`);

  // The sweep (#380, T26-069): always 0 stalls; the lab criteria are warnings in both modes.
  expect.soft(sweepStalls, 'sweep stalls (T26-069)').toBe(0);
  latencyChecks(info, sweepLatency, sweepInputToRaf, vsyncMs, ' (sweep)', 'warn');
  check(
    info,
    sweep.intervals.p50Ms <= vsyncMs + EPS && vsyncMs <= 1000 / 60 + EPS,
    `PRF-001: sweep interval median ${sweep.intervals.p50Ms.toFixed(2)} ms ≤ vsync ${vsyncMs.toFixed(2)} ms at ≥ 60 Hz`,
    'warn',
  );
  check(
    info,
    sweepLt.over16 === 0,
    `PRF-005: ${String(sweepLt.over16)} tasks over 16 ms between the sweep's marks`,
    'warn',
  );
});

// From #370 (T26-011): the same fling with the minimap and Prettify JSON on, over JSON lines.
test('bench:log-scroll prettify (functional always; lab thresholds with LOG_BENCH_GATE=enforce)', async ({
  page,
}, info) => {
  test.setTimeout(600_000);
  const cdp = await page.context().newCDPSession(page);

  // 0 ready: 10⁶ held of the `log-json` lines, the minimap and Prettify JSON on.
  await openBench(page, { page: 'log-json', minimap: true, prettify: true }, 300_000);
  const ready = await state(page);
  expect(ready.held).toBe(1_000_000);
  await expect(page.locator('[data-log-minimap]')).toHaveCount(1);

  // 1 calibrate.
  await scrollToOrd(page, 500_000);
  await atRest(page);
  await expect(page.locator('[data-log-row][data-pretty]').first()).toBeVisible();
  await recorder(page, true);
  await page.waitForFunction(() => (window.__frames?.length ?? 0) >= 121, undefined, {
    timeout: 30_000,
  });
  const vsyncMs = median(intervals(await recorder(page, false)));

  // 3 fling.
  const before = await page.evaluate(() => window.__logStreamBench?.topRow()?.ord ?? -1);
  let fling: number[] = [];
  let listFrames: FrameRecord[] = [];
  const events = await traced(page, async () => {
    await page.evaluate(() => performance.mark('bench:start'));
    await markFrames(page);
    await recorder(page, true);
    await gesture(page, cdp);
    fling = intervals(await recorder(page, false));
    await page.evaluate(() => performance.mark('bench:end'));
    listFrames = await frames(page);
  });
  const moved = await page.evaluate(() => window.__logStreamBench?.topRow()?.ord ?? -1);
  expect.soft(moved, 'the fling moved the list').not.toBe(before);

  // 5 trace.
  const lt = longTasks(events, {
    inputs: ['wheel', 'scroll'],
    marks: { start: 'bench:start', end: 'bench:end' },
  });
  const latency = eventLatencies(events, { types: LIST_INPUT_TYPES });
  const inputToRaf = inputToRafOf(listFrames);
  const report = {
    held: ready.held,
    vsyncMs,
    pretty: true,
    minimap: true,
    fling: { frames: fling.length, medianMs: median(fling), maxMs: Math.max(0, ...fling) },
    eventLatency: summary(latency),
    inputToRaf: { ...summary(inputToRaf), label: 'input to rAF (proxy: no raster or present)' },
    latencySource: latency.length >= 50 ? 'presentation' : 'inputToRaf',
    longTasks: lt.over16,
    tasks: lt.tasks.map((x) => [x.tsUs, Math.round(x.durMs * 10) / 10]),
    ciOver: lt.ciOver,
    worstMs: lt.worstMs,
    windowMs: lt.windowMs,
    mode: enforce ? 'enforce' : 'ci',
  };
  mkdirSync('test-results', { recursive: true });
  writeFileSync(
    'test-results/bench-log-scroll-pretty.json',
    `${JSON.stringify(report, null, 2)}\n`,
  );
  info.annotations.push({
    type: 'bench:log-scroll (minimap and prettify)',
    description: `vsync ${vsyncMs.toFixed(2)} ms; fling median ${report.fling.medianMs.toFixed(2)} ms, max ${report.fling.maxMs.toFixed(2)} ms; EventLatency median ${report.eventLatency.medianMs.toFixed(2)} ms, p99 ${report.eventLatency.p99Ms.toFixed(2)} ms (${String(latency.length)} samples); input to rAF (proxy: no raster or present) median ${report.inputToRaf.medianMs.toFixed(2)} ms, p99 ${report.inputToRaf.p99Ms.toFixed(2)} ms (${String(inputToRaf.length)} samples); ${String(lt.over16)} tasks over 16 ms`,
  });

  // Always.
  expect.soft((lt.counts['wheel'] ?? 0) + (lt.counts['scroll'] ?? 0), 'inputs').toBeGreaterThan(0);
  expect.soft(lt.ciOver, 'ciOver').toBe(0);
  latencyChecks(info, latency, inputToRaf, vsyncMs, ' (minimap and prettify on)');

  check(
    info,
    report.fling.medianMs <= vsyncMs + EPS && vsyncMs <= 1000 / 60 + EPS,
    `PRF-001: fling median ${report.fling.medianMs.toFixed(2)} ms ≤ vsync ${vsyncMs.toFixed(2)} ms at ≥ 60 Hz (minimap and prettify on)`,
  );
  check(
    info,
    lt.over16 === 0,
    `PRF-005: ${String(lt.over16)} tasks over 16 ms between the marks (minimap and prettify on)`,
  );
});

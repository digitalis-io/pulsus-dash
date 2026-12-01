/**
 * `bench:frame-gallery` (plan #68 C2d1 §4.1, §4.3; T05 §4.3; PRF-001, PRF-002, VIZ-004; report
 * only): every gallery page the engine draws, on each leg — `wasm-webgl2` (`&mode=t2`, lavapipe),
 * `wasm-webgpu` (SwiftShader: `skipped: 'leg-unavailable'` while `engine-legs.json` makes the leg
 * report-only or the browser cannot render it) and `canvas2d` (`&engine=canvas2d`, the baseline on
 * the same host) — under `SCRIPT` (zoom in, pan, zoom out) and, as `<page>-hover`, `HOVER`. Each
 * case opens the gallery afresh and has a 60 s box. Its presented frames (`chart-present`), draw
 * times (`chart-draw`), steps and coalescing go to `test-results/bench/bench-frame-gallery.json`.
 * Only the relative sanity checks fail the run: ≥ 2 presented frames, the window moved by a script,
 * a hover that moved the crosshair (counted per presented frame from `aria-valuenow`), the frame
 * still on its leg; a timed-out case and the budgets never do. Project `bench` (`make engine-bench`).
 */
import { expect, test, type Browser, type Page, type TestInfo } from '@playwright/test';
import {
  emptyDrive,
  summarise,
  type BenchLeg,
  type BenchResult,
} from '../scripts/lib/benchStats.ts';
import {
  drive,
  GALLERY_BOX_MS,
  HOVER,
  MIN_PRESENTS,
  open,
  READY_TIMEOUT_MS,
  readResults,
  report,
  reportGaps,
  SCRIPT,
  type Step,
} from './bench/frameBench.ts';
import { framesReady, liveCanvas, webgpuReportOnly } from './engine.ts';
import { frame, GALLERY_IDS, GALLERY_URL } from './helpers.ts';
import { SWIFTSHADER_ARGS } from '../playwright.engine.config.ts';

const GATE = 'bench:frame-gallery' as const;

/** The engine's gallery pages (`golden-engine-line.spec.ts`), with their volume (`dev/gallery.ts`). */
const PAGES: readonly { id: string; series: number; points: number }[] = [
  { id: 'line-1', series: 1, points: 1_440 },
  { id: 'line-50', series: 50, points: 50 * 1_440 },
  { id: 'line-gaps', series: 3, points: 3 * 1_440 },
  { id: 'line-600', series: 600, points: 600 * 60 },
  { id: 'line-thresholds', series: 3, points: 3 * 1_440 },
  { id: 'line-extreme', series: 1, points: 1_440 },
  { id: 'line-events', series: 1, points: 1_440 },
  // #282 Part 2b: the shaded page (report-only fps until the lab, T05 §4.3).
  { id: 'line-area', series: 3, points: 1_440 + 865 + 1_440 },
  // #405: a stacked page with its fill (report-only, as above).
  { id: 'line-stacked', series: 4, points: 240 + 121 + 240 + 240 },
];

const LEGS: readonly { leg: BenchLeg; query: string }[] = [
  { leg: 'wasm-webgl2', query: '&engine=wasm&mode=t2' },
  { leg: 'wasm-webgpu', query: '&engine=wasm' },
  { leg: 'canvas2d', query: '&engine=canvas2d' },
];

/** The frame's window as its last `a11y` reported it (the crosshair slider's range). */
async function windowOf(page: Page, id: string): Promise<[number, number]> {
  const s = frame(page, id).locator('[role="slider"]');
  return [
    Number(await s.getAttribute('aria-valuemin')),
    Number(await s.getAttribute('aria-valuemax')),
  ];
}

interface Hovers {
  /** Changes of the crosshair's `aria-valuenow`: one per presented hover. */
  events: number;
  /** It took a value other than its value before the case. */
  moved: boolean;
}

/**
 * Watches the frame's crosshair (`aria-valuenow`); the returned call stops and reads it. The engine
 * answers only the latest Overlay (C2b), so a slow frame may report a single hover.
 */
async function watchHovers(page: Page, id: string): Promise<() => Promise<Hovers>> {
  await frame(page, id).evaluate((f) => {
    const s = f.querySelector('[role="slider"]');
    const w = window as unknown as {
      __benchHovers: { events: number; values: Set<string>; was: string };
      __benchHoverObs?: MutationObserver;
    };
    w.__benchHovers = {
      events: 0,
      values: new Set(),
      was: s?.getAttribute('aria-valuenow') ?? '',
    };
    w.__benchHoverObs?.disconnect();
    const o = new MutationObserver((list) => {
      for (const m of list) {
        w.__benchHovers.events += 1;
        w.__benchHovers.values.add((m.target as Element).getAttribute('aria-valuenow') ?? '');
      }
    });
    if (s !== null) o.observe(s, { attributes: true, attributeFilter: ['aria-valuenow'] });
    w.__benchHoverObs = o;
  });
  return () =>
    page.evaluate(() => {
      const w = window as unknown as {
        __benchHovers: { events: number; values: Set<string>; was: string };
        __benchHoverObs?: MutationObserver;
      };
      w.__benchHoverObs?.disconnect();
      const h = w.__benchHovers;
      return { events: h.events, moved: [...h.values].some((v) => v !== h.was) };
    });
}

interface Run {
  result: BenchResult;
  hovers: Hovers;
  moved: boolean;
  /** The frame's renderer and the engine status after the run. */
  engine: string | null;
  status: string | null;
}

async function runCase(
  browser: Browser,
  leg: (typeof LEGS)[number],
  p: (typeof PAGES)[number],
  hover: boolean,
): Promise<Run | 'leg-unavailable'> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const page = await ctx.newPage();
    await open(page, `${GALLERY_URL}${leg.query}`);
    await expect(page.locator('[data-chart-frame][data-frame-ready="true"]')).toHaveCount(
      GALLERY_IDS.length,
      { timeout: READY_TIMEOUT_MS },
    );
    await framesReady(page);
    const canvas = liveCanvas(page, p.id);
    if ((await canvas.getAttribute('data-engine')) !== leg.leg) return 'leg-unavailable';
    await canvas.scrollIntoViewIfNeeded();
    const frameId = await frame(page, p.id).getAttribute('data-frame-id');
    if (frameId === null) throw new Error(`${p.id}: no data-frame-id`);
    const before = await windowOf(page, p.id);
    const stop = await watchHovers(page, p.id);
    const sel = `[data-gallery-id="${p.id}"] [data-chart-frame] canvas:not([data-retired])`;
    const t0 = Date.now();
    const d = await drive(page, sel, frameId, hover ? HOVER : SCRIPT, GALLERY_BOX_MS);
    if (hover && !d.timedOut) {
      // The engine answers the latest Overlay a frame later (C2b): its hover, inside the box.
      await page
        .waitForFunction(
          () =>
            (window as unknown as { __benchHovers: { events: number } }).__benchHovers.events > 0,
          undefined,
          { timeout: Math.max(1, GALLERY_BOX_MS - (Date.now() - t0)), polling: 50 },
        )
        .catch(() => undefined);
    }
    const hovers = await stop();
    const after = await windowOf(page, p.id);
    const result = summarise(
      {
        gate: GATE,
        case: hover ? `${p.id}-hover` : p.id,
        leg: leg.leg,
        points: p.points,
        series: p.series,
        ...(hover ? { hovers: hovers.events } : {}),
      },
      d,
    );
    return {
      result,
      hovers,
      moved: before[0] !== after[0] || before[1] !== after[1],
      engine: await liveCanvas(page, p.id).getAttribute('data-engine'),
      status: await page.locator('html').getAttribute('data-dash-status'),
    };
  } finally {
    await ctx.close();
  }
}

const skipped = (leg: BenchLeg, p: (typeof PAGES)[number], hover: boolean): BenchResult =>
  summarise(
    {
      gate: GATE,
      case: hover ? `${p.id}-hover` : p.id,
      leg,
      points: p.points,
      series: p.series,
      skipped: 'leg-unavailable',
    },
    emptyDrive(),
  );

/**
 * Plan #68 C2d1 §4.3: relative checks, never per step. A timed-out case is not a failure of its
 * frame count, but its script must have been dispatched and must have moved the window or the
 * crosshair (a drive that dispatches nothing fails).
 */
function sanity(r: Run): void {
  const what = `${r.result.case} ${r.result.leg}`;
  const hover = r.result.case.endsWith('-hover');
  expect.soft(r.engine, `${what}: still on its leg`).toBe(r.result.leg);
  expect.soft(r.status, `${what}: the engine did not fail`).not.toBe('4');
  expect
    .soft(r.result.steps, `${what}: every step dispatched`)
    .toBe((hover ? HOVER : SCRIPT).length);
  if (r.result.timedOut !== true)
    expect.soft(r.result.frames, `${what}: frames`).toBeGreaterThanOrEqual(MIN_PRESENTS);
  if (hover) {
    expect.soft(r.hovers.events, `${what}: a hover event`).toBeGreaterThan(0);
    expect.soft(r.hovers.moved, `${what}: the crosshair moved`).toBe(true);
  } else {
    expect.soft(r.moved, `${what}: the window moved`).toBe(true);
  }
}

test.describe(GATE, () => {
  test('bench:frame-gallery: every engine page on each leg, script and hover (report only)', async ({
    browser,
    playwright,
  }, info: TestInfo) => {
    test.setTimeout(90 * 60_000);
    const results: BenchResult[] = [];
    const runs: Run[] = [];
    for (const leg of LEGS) {
      let b: Browser | null = browser;
      if (leg.leg === 'wasm-webgpu') {
        b = webgpuReportOnly()
          ? null
          : await playwright.chromium.launch({ channel: 'chromium', args: [...SWIFTSHADER_ARGS] });
      }
      try {
        for (const p of PAGES) {
          for (const hover of [false, true]) {
            const r = b === null ? 'leg-unavailable' : await runCase(b, leg, p, hover);
            if (r === 'leg-unavailable') {
              results.push(skipped(leg.leg, p, hover));
              continue;
            }
            results.push(r.result);
            runs.push(r);
          }
        }
      } finally {
        if (b !== null && b !== browser) await b.close();
      }
    }
    await report(info, results);
    for (const r of runs) sanity(r);
    // The gated legs never skip.
    for (const r of results.filter((x) => x.leg !== 'wasm-webgpu'))
      expect.soft(r.skipped, `${r.case} ${r.leg}: not skipped`).toBeUndefined();
    const want = LEGS.flatMap((l) =>
      PAGES.flatMap((p) => [
        { case: p.id, leg: l.leg },
        { case: `${p.id}-hover`, leg: l.leg },
      ]),
    );
    expect(reportGaps(readResults(GATE), want), 'the report').toEqual([]);
  });
});

/**
 * `bench:frame-gallery` `bargauge-2000` (#415; T22 §4.7.10, report only): the 2 000-row
 * `bargauge-lcd` page scrolled end to end and back by 160 plain wheels of 300 px, on Canvas 2D
 * (the bar gauge has no engine marks yet, ADR-0047). Budget: median 60 fps, p99 ≥ 45 fps on (b).
 */
const GAUGE_SCROLL: readonly Step[] = [
  ...Array.from({ length: 80 }, (): Step => ({ kind: 'wheel', dy: 300, ctrl: false })),
  ...Array.from({ length: 80 }, (): Step => ({ kind: 'wheel', dy: -300, ctrl: false })),
];

test.describe(`${GATE} bargauge`, () => {
  test('bench:frame-gallery: bargauge-2000 scroll on canvas2d (report only)', async ({
    browser,
  }, info: TestInfo) => {
    test.setTimeout(5 * 60_000);
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page = await ctx.newPage();
      await open(page, '/t/demo/dev/bargauge?page=bargauge-lcd&engine=canvas2d');
      const host = page.locator('[data-gauge-gallery="bargauge-lcd"] [data-chart-frame]');
      const frameId = await host.getAttribute('data-frame-id');
      if (frameId === null) throw new Error('bargauge-lcd: no data-frame-id');
      const sel =
        '[data-gauge-gallery="bargauge-lcd"] [data-chart-frame] canvas:not([data-retired])';
      const d = await drive(page, sel, frameId, GAUGE_SCROLL, GALLERY_BOX_MS);
      const result = summarise(
        { gate: GATE, case: 'bargauge-2000', leg: 'canvas2d', points: 2000, series: 2000 },
        d,
      );
      await report(info, [result]);
      expect.soft(result.steps, 'every step dispatched').toBe(GAUGE_SCROLL.length);
      if (result.timedOut !== true)
        expect.soft(result.frames, 'frames').toBeGreaterThanOrEqual(MIN_PRESENTS);
    } finally {
      await ctx.close();
    }
  });
});

/**
 * `bench:frame-gallery` `gauge-64` (#431; T22 §4.8.4, report only): the 64-tile gauge page redrawn
 * 24 times by resizing its cell (each resize is one full draw of every tile), on Canvas 2D (the
 * gauge has no engine marks yet, ADR-0057). Budget: p95 ≤ 8 ms per frame on Canvas 2D.
 */
test.describe(`${GATE} gauge`, () => {
  test('bench:frame-gallery: gauge-64 redraw on canvas2d (report only)', async ({
    browser,
  }, info: TestInfo) => {
    test.setTimeout(3 * 60_000);
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page = await ctx.newPage();
      await open(page, '/t/demo/dev/gauges?page=gauge-64&engine=canvas2d');
      const host = page.locator('[data-gauge-tiles="gauge-64"] [data-chart-frame]');
      await expect(host).toHaveAttribute('data-frame-ready', 'true');
      const ms = await page.evaluate(async () => {
        const out: number[] = [];
        const obs = new PerformanceObserver((list) => {
          for (const e of list.getEntries()) if (e.name === 'chart-draw') out.push(e.duration);
        });
        obs.observe({ type: 'measure', buffered: false });
        const cell = document.querySelector<HTMLElement>('[data-gauge-tiles="gauge-64"] > div');
        if (cell === null) return out;
        for (let k = 0; k < 24; k++) {
          // CSSOM, not a style tag (CSP style-src 'self').
          cell.style.width = `${String(700 - (k % 2) * 40)}px`;
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        }
        obs.disconnect();
        return out;
      });
      const sorted = [...ms].sort((a, b) => a - b);
      const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? NaN;
      const line = `gauge-64 canvas2d: ${String(sorted.length)} draws, p95 ${p95.toFixed(2)} ms (budget 8 ms)`;
      console.log(`${GATE} (report only): ${line}`);
      info.annotations.push({ type: GATE, description: line });
      expect.soft(sorted.length, 'draws').toBeGreaterThanOrEqual(12);
    } finally {
      await ctx.close();
    }
  });
});

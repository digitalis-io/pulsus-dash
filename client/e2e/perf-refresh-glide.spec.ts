/**
 * `bench:refresh-glide` (ADR-0054): a refresh follow on a line panel of 10 series of about 1 000
 * points each (the last 4 h on a 15 s grid), on the http-mode BFF against the PulsusDB fake, with a
 * real clock and a 10 s auto-refresh. Through the glide every animation frame should show a new
 * window: the frames that moved are at least 80 % of the display's frames over the glide's span
 * (its idle animation frame interval, measured before the glide: a busy main thread also slows the
 * animation frames), and no main-thread task in that span takes more than 8 ms (Chromium's trace,
 * `RunTask` on the thread that marked the glide's frames). The numbers are reported in `test-results/bench-refresh-glide.json`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard, type PanelInput } from './boardApi.ts';
import { waitReady } from './helpers.ts';

const PANELS: readonly PanelInput[] = [
  {
    id: 'w-1',
    title: 'Wide line',
    text: 'refresh_follow_wide{p="w1"}',
    grid: [0, 0, 12, 8],
    vis: { kind: 'line' },
  },
];

interface Sample {
  readonly t: number;
  readonly view: string | null;
}

interface TraceEvent {
  readonly name: string;
  readonly ph: string;
  readonly ts: number;
  readonly dur?: number;
  readonly pid: number;
  readonly tid: number;
  readonly args?: { readonly name?: string };
}

/** One sample per animation frame of the chart's drawn window; a moved frame is marked. */
async function startSampling(page: Page): Promise<void> {
  await page.evaluate(() => {
    const host = document.querySelector<HTMLElement>('[data-chart-frame]');
    const rows: { t: number; view: string | null }[] = [];
    const w = window as unknown as { __rows?: unknown; __stop?: () => void };
    w.__rows = rows;
    let on = true;
    w.__stop = () => {
      on = false;
    };
    let last: string | null = null;
    const tick = (t: number): void => {
      if (!on) return;
      const view = host?.dataset['view'] ?? null;
      if (view !== last && last !== null) performance.mark('glide-frame');
      last = view;
      rows.push({ t, view });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

/** The span of the first glide in `rows`: its first and last moved frame. */
function glideOf(rows: readonly Sample[]): { first: number; last: number } | null {
  let first = -1;
  let last = -1;
  for (let i = 1; i < rows.length; i++) {
    if (rows[i]?.view === rows[i - 1]?.view) {
      // A glide ends at its first still frame after 5 still ones.
      if (first >= 0 && i - last > 5) break;
      continue;
    }
    if (first < 0) first = i;
    last = i;
  }
  return first < 0 ? null : { first, last };
}

test.describe('bench:refresh-glide', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('a refresh glide paints its frames, each cheap', async ({ page, request }, info) => {
    test.setTimeout(60_000);
    uid = await createBoard(request, `Refresh glide ${crypto.randomUUID()}`, PANELS);
    const url = `/t/demo/board/${uid}?from=now-4h&to=now&refresh=10s`;
    await page.goto(url);
    await waitReady(page, url);
    const frame = page.locator('[data-chart-frame]');
    await expect(frame).toHaveAttribute('data-frame-ready', 'true', { timeout: 20_000 });
    await expect(frame).toHaveAttribute('data-view', /^\d+:\d+$/);
    // Let the first answer's motion and renders settle before the measured refresh.
    await page.waitForTimeout(1_000);
    const cdp = await page.context().newCDPSession(page);
    const events: TraceEvent[] = [];
    cdp.on('Tracing.dataCollected', (e) => {
      events.push(...(e.value as unknown as TraceEvent[]));
    });
    const complete = new Promise<void>((r) => {
      cdp.once('Tracing.tracingComplete', () => {
        r();
      });
    });
    await cdp.send('Tracing.start', {
      categories:
        'toplevel,devtools.timeline,disabled-by-default-devtools.timeline,blink.user_timing',
      transferMode: 'ReportEvents',
    });
    await startSampling(page);
    // The next auto-refresh tick (within 10 s) moves the window: wait for its glide to land.
    await expect
      .poll(
        async () =>
          glideOf(await page.evaluate(() => (window as unknown as { __rows: Sample[] }).__rows)) !==
          null,
        { timeout: 15_000 },
      )
      .toBe(true);
    await page.waitForTimeout(800);
    const rows = await page.evaluate(() => {
      const w = window as unknown as { __rows: Sample[]; __stop: () => void };
      w.__stop();
      return w.__rows;
    });
    await cdp.send('Tracing.end');
    await complete;
    const g = glideOf(rows);
    expect(g, 'a glide').not.toBeNull();
    if (g === null) return;
    const span = rows.slice(g.first, g.last + 1);
    const moved = span.filter((r, i) => i === 0 || r.view !== span[i - 1]?.view).length;
    // The display's frame interval: the median animation frame interval before the glide.
    const idle = rows
      .slice(1, g.first)
      .map((r, i) => r.t - (rows[i]?.t ?? r.t))
      .sort((x, y) => x - y);
    const interval = idle[Math.floor(idle.length / 2)] ?? 1000 / 60;
    const spanMs = (span.at(-1)?.t ?? 0) - (span[0]?.t ?? 0);
    const display = Math.round(spanMs / interval) + 1;
    // The main thread: the thread that marked the glide's frames; its tasks in the glide's span.
    const marked = events.filter((e) => e.name === 'glide-frame');
    const marks = marked.map((e) => e.ts);
    const main = marked[0] === undefined ? '' : `${String(marked[0].pid)}:${String(marked[0].tid)}`;
    const a = Math.min(...marks);
    const z = Math.max(...marks);
    // Tasks from the first moved frame's on (the answer's commit runs before it, in the hold).
    const tasks = events.filter(
      (e) =>
        e.name === 'RunTask' &&
        e.ph === 'X' &&
        `${String(e.pid)}:${String(e.tid)}` === main &&
        e.ts > a &&
        e.ts <= z,
    );
    const longest = Math.max(0, ...tasks.map((e) => (e.dur ?? 0) / 1000));
    const result = {
      frames: span.length,
      display,
      intervalMs: interval,
      moved,
      painted: moved / display,
      spanMs,
      tasks: tasks.length,
      longestTaskMs: longest,
    };
    mkdirSync('test-results', { recursive: true });
    writeFileSync('test-results/bench-refresh-glide.json', `${JSON.stringify(result, null, 2)}\n`);
    // The glide's span of the trace, for a look at a slow task (Chrome's trace viewer).
    writeFileSync(
      'test-results/bench-refresh-glide-trace.json',
      JSON.stringify({
        traceEvents: events.filter((e) => e.ts >= a - 50_000 && e.ts <= z + 50_000),
      }),
    );
    info.annotations.push({
      type: 'bench:refresh-glide',
      description: `${String(moved)} of ${String(display)} display frames moved, longest task ${longest.toFixed(1)} ms`,
    });
    expect(spanMs, JSON.stringify(result)).toBeGreaterThan(200);
    expect(result.tasks, JSON.stringify(result)).toBeGreaterThan(0);
    expect(result.painted, JSON.stringify(result)).toBeGreaterThanOrEqual(0.8);
    expect(marks.length, 'trace marks').toBeGreaterThan(2);
    expect(longest, JSON.stringify(result)).toBeLessThanOrEqual(8);
  });
});

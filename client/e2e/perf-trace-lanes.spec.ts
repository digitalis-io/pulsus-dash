/**
 * `bench:trace-lanes-1e5` (SRF-086, T23-043): 100,000 steps on the stub. The script of a frame while the wheel zooms in and
 * out and the lanes are dragged (8 ms at most, T23-043), the frames, the longest task of the page while it opens, how long
 * from the first bytes to the picture, and the page's memory. Reported; only the script's median is held against its limit,
 * since a shared host says nothing of frames (T05-006).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { open } from './helpers.ts';

const SCRIPT_MS = 8;

interface Probe {
  frames: number[];
  script: number[];
  tasks: number[];
  sent: number;
}

test('bench:trace-lanes-1e5', async ({ page }, info) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => {
    const probe: Probe = { frames: [], script: [], tasks: [], sent: 0 };
    Object.assign(window, { __probe: probe });
    // What the page does in a frame: the time in its own callbacks.
    const ask = window.requestAnimationFrame.bind(window);
    let spent = 0;
    let last = 0;
    window.requestAnimationFrame = (f) =>
      ask((now) => {
        if (now !== last) {
          if (last > 0) {
            probe.frames.push(now - last);
            probe.script.push(spent);
          }
          last = now;
          spent = 0;
        }
        const from = performance.now();
        f(now);
        spent += performance.now() - from;
      });
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) if (probe.sent > 0) probe.tasks.push(e.duration);
    }).observe({ entryTypes: ['longtask'] });
    const post = Reflect.get(Worker.prototype, 'postMessage') as (...a: unknown[]) => void;
    Worker.prototype.postMessage = function (this: Worker, ...a: unknown[]) {
      const m = a[0] as { t?: string } | null;
      if (m?.t === 'chunk' && probe.sent === 0) probe.sent = performance.now();
      Reflect.apply(post, this, a);
    } as typeof post;
  });
  const id = `7ace${'2'.padStart(28, '0')}`;
  await open(page, `/t/demo/query/traceql/trace/${id}?from=now-1h&to=now&refresh=off`);
  const lanes = page.getByRole('application');
  await expect(lanes).toBeVisible();
  const opened = await page.evaluate(async () => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const { sent, tasks } = (window as unknown as { __probe: Probe }).__probe;
    return { picture: performance.now() - sent, tasks: [...tasks] };
  });
  await expect(page.getByText(/steps drawn as how many work at once/)).toBeVisible();
  const memory = await page.evaluate(async () => {
    const p = performance as unknown as {
      measureUserAgentSpecificMemory?: () => Promise<{
        bytes: number;
        breakdown: { bytes: number; attribution: { scope: string }[] }[];
      }>;
    };
    const m = await p.measureUserAgentSpecificMemory?.().catch(() => undefined);
    if (m === undefined) return null;
    const of = (scope: RegExp) =>
      m.breakdown
        .filter((b) => b.attribution.some((a) => scope.test(a.scope)))
        .reduce((n, b) => n + b.bytes, 0);
    return { worker: of(/Worker/), page: of(/Window/), all: m.bytes };
  });

  const b = await lanes.boundingBox();
  if (b === null) throw new Error('no lanes');
  const run = async (move: () => Promise<void>) => {
    await page.evaluate(() => {
      const { __probe: p } = window as unknown as { __probe: Probe };
      p.frames.length = p.script.length = 0;
    });
    await move();
    return page.evaluate(() => {
      const { frames, script } = (window as unknown as { __probe: Probe }).__probe;
      const at = (of: number[], q: number) =>
        [...of].sort((x, y) => x - y)[Math.floor(q * (of.length - 1))] ?? 0;
      return {
        n: frames.length,
        frame: { p50: at(frames, 0.5), p95: at(frames, 0.95) },
        script: { p50: at(script, 0.5), p95: at(script, 0.95), most: at(script, 1) },
      };
    });
  };
  const [x, y] = [b.x + b.width * 0.6, b.y + b.height * 0.5];
  await page.mouse.move(x, y);
  const zoom = await run(async () => {
    for (const by of [-60, 60])
      for (let i = 0; i < 90; i++) {
        await page.mouse.wheel(0, by);
        await page.waitForTimeout(12);
      }
  });
  await page.mouse.wheel(0, -1200);
  const drag = await run(async () => {
    await page.mouse.down();
    for (let i = 0; i < 150; i++) await page.mouse.move(x + 300 * Math.sin(i / 12), y);
    await page.mouse.up();
  });

  const report = {
    picture: opened.picture,
    longestTask: Math.max(0, ...opened.tasks),
    memory,
    zoom,
    drag,
  };
  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/bench-trace-lanes.json', `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report));
  info.annotations.push({ type: 'bench:trace-lanes-1e5', description: JSON.stringify(report) });
  expect(zoom.n).toBeGreaterThan(30);
  expect(zoom.script.p50).toBeLessThanOrEqual(SCRIPT_MS);
  expect(drag.script.p50).toBeLessThanOrEqual(SCRIPT_MS);
});

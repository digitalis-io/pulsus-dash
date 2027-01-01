/**
 * `bench:trace-lanes-1e5` (SRF-086, T23-043): 100,000 steps on the stub. The script of a frame while the wheel zooms in and
 * out and the lanes are dragged (8 ms at most, T23-043), the frames, the longest task of the page while it opens, how long
 * from the first bytes to the picture, and the page's memory. Reported; only the script's median is held against its limit,
 * since a shared host says nothing of frames (T05-006).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type CDPSession } from '@playwright/test';
import { waitReady } from './helpers.ts';

const SCRIPT_MS = 8;

interface Probe {
  frames: number[];
  script: number[];
  tasks: number[];
  sent: number;
}

interface Usage {
  readonly usedSize: number;
  /** What typed arrays hold, beside the heap. */
  readonly backingStorageSize?: number;
}
const bytesOf = (u: Usage): number => u.usedSize + (u.backingStorageSize ?? 0);
const heap = async (cdp: CDPSession): Promise<number> => {
  await cdp.send('HeapProfiler.collectGarbage');
  return bytesOf(await cdp.send('Runtime.getHeapUsage'));
};

/** Follows the page's workers; what it returns asks the largest for its memory. */
async function workerHeapOf(cdp: CDPSession): Promise<() => Promise<number>> {
  const sessions: string[] = [];
  const waiting = new Map<number, (u: Usage) => void>();
  cdp.on('Target.attachedToTarget', ({ sessionId }) => sessions.push(sessionId));
  cdp.on('Target.receivedMessageFromTarget', ({ message }) => {
    const m = JSON.parse(message) as { id?: number; result?: Usage };
    if (m.id !== undefined && m.result !== undefined) waiting.get(m.id)?.(m.result);
  });
  await cdp.send('Target.setAutoAttach', {
    autoAttach: true,
    waitForDebuggerOnStart: false,
    flatten: false,
  });
  let id = 0;
  return async () => {
    const all = sessions.map((sessionId) => {
      const n = ++id;
      const answer = new Promise<number>((done) => {
        waiting.set(n, (u) => {
          done(bytesOf(u));
        });
        // One that has ended doesn't answer.
        setTimeout(done, 2_000, 0);
      });
      const message = JSON.stringify({ id: n, method: 'Runtime.getHeapUsage' });
      void cdp.send('Target.sendMessageToTarget', { sessionId, message }).catch(() => undefined);
      return answer;
    });
    return Math.max(0, ...(await Promise.all(all)));
  };
}

/** As rows with its 4,000 batches open, the same is scrolled, too; and six workers with 1,000 queries each, side by side as rows. */
const SHAPES = [
  { n: 2, as: '', file: 'lanes', rows: false },
  { n: 2, as: ' as rows', file: 'rows', rows: true },
  { n: 11, as: ' full runs as rows', file: 'runs', rows: true },
] as const;
for (const { n, as, file, rows } of SHAPES)
  test(`bench:trace-lanes-1e5${as}`, async ({ page }, info) => {
    test.setTimeout(180_000);
    await page.addInitScript(() => {
      const probe: Probe = { frames: [], script: [], tasks: [], sent: 0 };
      Object.assign(window, { __probe: probe });
      // What the page does in a frame: the time in its own callbacks. Another one asks for every frame there is.
      const ask = window.requestAnimationFrame.bind(window);
      let spent = 0;
      let last = 0;
      const each = (now: number): void => {
        if (last > 0) {
          probe.frames.push(now - last);
          if (spent > 0) probe.script.push(spent);
        }
        last = now;
        spent = 0;
        ask(each);
      };
      ask(each);
      window.requestAnimationFrame = (f) =>
        ask((now) => {
          const from = performance.now();
          f(now);
          spent += performance.now() - from;
        });
      new PerformanceObserver((l) => {
        // What was before the first bytes is the stub, which makes the trace on the page.
        for (const e of l.getEntries())
          if (probe.sent > 0 && e.startTime >= probe.sent) probe.tasks.push(e.duration);
      }).observe({ entryTypes: ['longtask'] });
      const post = Reflect.get(Worker.prototype, 'postMessage') as (...a: unknown[]) => void;
      Worker.prototype.postMessage = function (this: Worker, ...a: unknown[]) {
        const m = a[0] as { t?: string } | null;
        if (m?.t === 'chunk' && probe.sent === 0) probe.sent = performance.now();
        Reflect.apply(post, this, a);
      } as typeof post;
    });
    const id = `7ace${String(n).padStart(28, '0')}`;
    const cdp = await page.context().newCDPSession(page);
    const workerHeap = await workerHeapOf(cdp);
    // The clock is the real one: a fixed one takes the place of `performance`, too.
    const url = `/t/demo/query/traceql/trace/${id}?from=now-1h&to=now&refresh=off${rows ? '&split=rows' : ''}`;
    await page.goto(url);
    await waitReady(page, url);
    const lanes = page.getByRole('application');
    await expect(lanes).toBeVisible();
    const opened = await page.evaluate(async () => {
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const { sent, tasks } = (window as unknown as { __probe: Probe }).__probe;
      return { picture: performance.now() - sent, tasks: [...tasks] };
    });
    await expect(
      page.getByText(
        rows ? /steps folded into \d+ rows?$/ : /steps drawn as how many work at once/,
      ),
    ).toBeVisible();
    const memory = { page: await heap(cdp), worker: await workerHeap() };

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
    let scroll = null;
    if (rows && n === 2) {
      await page.mouse.click(b.x + 120, b.y + 30 + 1.5 * 30);
      await expect(page.getByText(/steps folded into/)).toHaveCount(0);
      await page.mouse.move(b.x + 120, b.y + 200);
      scroll = await run(async () => {
        for (let i = 0; i < 120; i++) {
          await page.mouse.wheel(0, 400);
          await page.waitForTimeout(12);
        }
      });
    }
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
      scroll,
    };
    mkdirSync('test-results', { recursive: true });
    writeFileSync(`test-results/bench-trace-${file}.json`, `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify(report));
    info.annotations.push({ type: 'bench:trace-lanes-1e5', description: JSON.stringify(report) });
    if (scroll !== null) expect(scroll.script.p50).toBeLessThanOrEqual(SCRIPT_MS);
    expect(zoom.n).toBeGreaterThan(30);
    expect(zoom.script.p50).toBeLessThanOrEqual(SCRIPT_MS);
    expect(drag.script.p50).toBeLessThanOrEqual(SCRIPT_MS);
  });

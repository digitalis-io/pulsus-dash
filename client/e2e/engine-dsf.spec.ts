/**
 * `e2e:engine-dsf` (plan #68 D2 §5, E1–E6): range data reaches the MT engine as DSF, decoded on
 * the pool, and the line frame takes the chunk by reference. Project `lavapipe` (WebGL2 on the
 * pinned Mesa) against the http BFF over the PulsusDB fake (port 4174, as the engine leg of
 * `e2e:selection-sources`), on the fault build with `?probe=1`; E6 on `lavapipe-st`.
 *
 * A board's first query can run before the engine boots and so goes as JSON (R3). A line panel's
 * range run is the range store's (#315): a settled window is served from the buckets it holds, so
 * invalidating the query alone sends nothing. So a case either opens its board in the page once a
 * boot board has started the engine (`withBootedBoard`: the panel's first run is a cold load that
 * asks for DSF; the frame takes the chunk by reference where the panel is outside the store,
 * `DIRECT`), or presses Refresh now, which moves the refresh epoch: the view's visible run, then
 * its flanks and zoom-out ladder, are read again, each its own request, and stitched by value.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { expect, test, type Page, type Request, type Route, type TestInfo } from '@playwright/test';
import { colour } from '../src/styles/tokens.ts';
import { HTTP_BFF } from './bff.ts';
import { createBoard, deleteBoard, type PanelInput } from './boardApi.ts';
import { compareImages, decodePng, engineModeOf } from './engine.ts';
import { fakeRequests } from './fake.ts';
import { boardUrl, panel, S_FROM, S_TO } from './inspectorBoards.ts';

const RANGE = '/api/dash/v1/query/promql/range';
const DSF = 'application/vnd.pulsus.dash-stream';
const ENGINE = '&engine=wasm&mode=t2&probe=1';
/** `max_payload` (`wire/schemas/limits.json`). */
const MAX_PAYLOAD = 64 << 20;

/** The worker's chunk table and its decodes in flight (`__dashProbe.chunks()`). */
interface ChunkStats {
  count: number;
  bytes: number;
  unheld: number;
  inflight: number;
}

interface Decodes {
  begun: number;
  done: number;
  failed: number;
  retried: number;
  /** `retried` by decline reason (#556). */
  retriedBy: { limit: number; ids: number; busy: number; gone: number };
  aborted: number;
  credited: number;
  byRef: number;
}

declare global {
  interface Window {
    __dashProbe?: {
      decodes(): Decodes;
      chunks(): Promise<ChunkStats | null>;
      decoder(on: boolean): void;
    };
    __dashProbeQueries?: {
      invalidateQueries(f?: { predicate: (q: { queryKey: unknown }) => boolean }): Promise<void>;
      cancelQueries(): Promise<void>;
      clear(): void;
    };
    __bodyReads: string[];
    __dashProbeRangeStore?: { dropTenant(tenant: string): void };
  }
}

const LINE: PanelInput[] = [
  { id: 'a', title: 'A', text: 'inspector_two', grid: [0, 0, 12, 8], vis: { kind: 'line' } },
];
/**
 * A line panel outside the range store (`@ start()` depends on the request's window): one request
 * per window, whose answer goes to the frame by reference (E1 to E3). A store-backed one draws a
 * copy: its requests bring points that are dropped (#811, ADR-0087).
 */
const DIRECT_QUERY = 'inspector_two @ start()';
const DIRECT: PanelInput[] = LINE.map((p) => ({ ...p, text: DIRECT_QUERY }));

test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

const only = (info: TestInfo, project: string): void => {
  test.skip(info.project.name !== project, `${project} project only`);
};

/** `Response.json`/`text`/`arrayBuffer` calls on main, by URL (installed before the page). */
async function spyBodyReads(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__bodyReads = [];
    for (const m of ['json', 'text', 'arrayBuffer', 'blob'] as const) {
      const orig = Reflect.get(Response.prototype, m) as (this: Response) => Promise<unknown>;
      Object.defineProperty(Response.prototype, m, {
        value: function (this: Response) {
          window.__bodyReads.push(`${m} ${this.url}`);
          return orig.call(this);
        },
      });
    }
  });
}

async function withLineBoard(
  page: Page,
  request: Parameters<typeof createBoard>[0],
  panels: PanelInput[],
  extra: string,
  body: (uid: string) => Promise<void>,
): Promise<void> {
  const uid = await createBoard(request, `engine dsf ${crypto.randomUUID()}`, panels);
  try {
    await page.goto(boardUrl(uid, S_FROM, S_TO, extra));
    await page.locator('html[data-shell-ready="true"]').waitFor();
    await body(uid);
  } finally {
    await deleteBoard(request, uid);
  }
}

/** A line panel of another query (any grid): it boots the engine before a case's board opens. */
const BOOT: PanelInput[] = [
  { id: 'boot', title: 'Boot', text: 'overscan_wave', grid: [0, 0, 12, 8], vis: { kind: 'line' } },
];

/** An in-page navigation (the router follows `popstate`): the engine and its worker stay. */
async function navigate(page: Page, url: string): Promise<void> {
  await page.evaluate((u) => {
    history.pushState(null, '', u);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, url);
}

/**
 * Opens a boot board on the MT engine, waits for its runs to end, runs `ready`, then opens the
 * case's board in the page: every range run of `panels` is a cold store load made with the engine
 * up, so it asks for DSF from the first request.
 */
async function withBootedBoard(
  page: Page,
  request: Parameters<typeof createBoard>[0],
  panels: PanelInput[],
  ready: () => Promise<void>,
  body: () => Promise<void>,
): Promise<void> {
  const boot = await createBoard(request, `engine dsf boot ${crypto.randomUUID()}`, BOOT);
  const uid = await createBoard(request, `engine dsf ${crypto.randomUUID()}`, panels);
  try {
    await page.goto(boardUrl(boot, S_FROM, S_TO, ENGINE));
    await page.locator('html[data-shell-ready="true"]').waitFor();
    await onEngine(page, 'boot');
    await quiet(page);
    await ready();
    await navigate(page, boardUrl(uid, S_FROM, S_TO, ENGINE));
    await body();
  } finally {
    await deleteBoard(request, uid);
    await deleteBoard(request, boot);
  }
}

/** No decode in flight, and none begun over one more settle (the boot board's passes ended). */
async function quiet(page: Page): Promise<void> {
  await expect
    .poll(
      async () => {
        const idle = async (): Promise<number | null> => {
          const d = await decodes(page);
          const c = await chunkStats(page);
          return d.done + d.failed + d.aborted === d.begun && (c?.inflight ?? 0) === 0
            ? d.begun
            : null;
        };
        const a = await idle();
        if (a === null) return 'busy';
        await settled(page);
        return (await idle()) === a ? 'quiet' : 'busy';
      },
      { timeout: 30_000 },
    )
    .toBe('quiet');
}

/** The panel's line frame on the engine, ready. */
async function onEngine(page: Page, id: string): Promise<void> {
  await expect(panel(page, id).locator('[data-frame-ready="true"]')).toHaveCount(1, {
    timeout: 30_000,
  });
  await expect(panel(page, id).locator('canvas:not([data-retired])')).toHaveAttribute(
    'data-engine',
    'wasm-webgl2',
  );
}

const decodes = (page: Page): Promise<Decodes> =>
  page.evaluate(() => {
    const p = window.__dashProbe;
    if (p === undefined) throw new Error('no probe');
    return p.decodes();
  });

const chunkStats = (page: Page): Promise<ChunkStats | null> =>
  page.evaluate(() => window.__dashProbe?.chunks() ?? Promise.resolve(null));

/** Refresh now (the engine is up now: range requests ask for DSF). */
async function refetch(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Refresh now' }).click();
}

/**
 * The range requests from now on (of `query` only, when given): their `Accept`, and their
 * responses' `Content-Type`.
 */
function rangeTraffic(page: Page, query?: string): { accept: string[]; type: string[] } {
  const t = { accept: [] as string[], type: [] as string[] };
  const ours = (r: Request): boolean =>
    new URL(r.url()).pathname === RANGE &&
    (query === undefined || (r.postData() ?? '').includes(JSON.stringify(query)));
  page.on('request', (r) => {
    if (ours(r)) t.accept.push(r.headers()['accept'] ?? '');
  });
  page.on('response', (r) => {
    if (ours(r.request())) t.type.push(r.headers()['content-type'] ?? '');
  });
  return t;
}

/** A range request's body (`query`, `from`, `to`, `step_ms`). */
interface RangeBody {
  query: string;
  from: number;
  to: number;
  step_ms: number;
}

const bodyOf = (r: Request): RangeBody | null => {
  try {
    return JSON.parse(r.postData() ?? '') as RangeBody;
  } catch {
    return null;
  }
};

/**
 * Lets the first range request of `query` through and holds every later one until `release`, so the
 * frame keeps the cold load's own answer: by reference on DSF, and the only data the panel has. `first` is that request's body once sent.
 */
async function holdAfterFirst(
  page: Page,
  query: string,
): Promise<{ first: () => RangeBody | null; held: () => number; release: () => Promise<void> }> {
  let first: RangeBody | null = null;
  let held = 0;
  let open = (): void => undefined;
  const gate = new Promise<void>((r) => {
    open = r;
  });
  const handler = async (route: Route): Promise<void> => {
    const b = bodyOf(route.request());
    if (b?.query !== query) {
      await route.fallback();
      return;
    }
    if (first === null) {
      first = b;
      await route.fallback();
      return;
    }
    held++;
    await gate;
    // A held request the page cancelled meanwhile has nothing to continue.
    await route.fallback().catch(() => undefined);
  };
  await page.route(`**${RANGE}**`, handler);
  return {
    first: () => first,
    held: () => held,
    release: async () => {
      open();
      await page.unroute(`**${RANGE}**`, handler);
    },
  };
}

/** The first request covers the case's window at the panel's step: the visible run. */
function expectVisible(b: RangeBody | null): void {
  expect(b).not.toBeNull();
  expect(b?.from).toBeLessThanOrEqual(S_FROM);
  expect(b?.to).toBeGreaterThanOrEqual(S_TO);
}

/** A screenshot of the panel's live canvas once two in a row are equal (the frame has drawn). */
async function stableShot(page: Page, id: string, info: TestInfo, name: string): Promise<string> {
  const c = panel(page, id).locator('canvas:not([data-retired])');
  const last: { shot: Buffer | null } = { shot: null };
  await expect
    .poll(
      async () => {
        await settled(page);
        const s = await c.screenshot({ scale: 'device' });
        const same = last.shot !== null && s.equals(last.shot);
        last.shot = s;
        return same;
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  const path = info.outputPath(`${name}.png`);
  mkdirSync(dirname(path), { recursive: true });
  if (last.shot === null) throw new Error('no shot');
  writeFileSync(path, last.shot);
  return path;
}

/** The panel's legend as it reads: its rows' names and last values. */
const legend = (page: Page, id: string): Promise<string> =>
  panel(page, id).locator('[data-panel-legend]').innerText();

/** The legend's rows (each has a Select toggle). */
const legendRows = (page: Page, id: string) =>
  panel(page, id).getByRole('button', { name: /^Select / });

/** Waits for the panel's frame to settle after a refetch (two drawn frames apart). */
async function settled(page: Page): Promise<void> {
  await page.evaluate(() => new Promise((r) => setTimeout(r, 750)));
}

test.describe('e2e:engine-dsf', () => {
  test('e2e:engine-dsf E1 board line panel: DSF to the engine, by reference', async ({
    page,
    request,
  }, info) => {
    only(info, 'lavapipe');
    test.setTimeout(120_000);
    let reference = '';
    await withLineBoard(page, request, DIRECT, '&engine=canvas2d', async () => {
      await expect(panel(page, 'a').locator('[data-frame-ready="true"]')).toHaveCount(1);
      await expect(legendRows(page, 'a')).toHaveCount(2);
      reference = await legend(page, 'a');
    });
    expect(reference).toContain('inspector_two');
    await spyBodyReads(page);
    let traffic = { accept: [] as string[], type: [] as string[] };
    let before: Decodes | null = null;
    await withBootedBoard(
      page,
      request,
      DIRECT,
      async () => {
        traffic = rangeTraffic(page, DIRECT_QUERY);
        before = await decodes(page);
        await page.evaluate(() => (window.__bodyReads = []));
      },
      async () => {
        const start = before;
        if (start === null) throw new Error('no start');
        await onEngine(page, 'a');
        // Every request answered and decoded.
        await expect
          .poll(async () => {
            const done = (await decodes(page)).done - start.done;
            const n = traffic.accept.length;
            return n >= 1 && traffic.type.length === n && done === n
              ? 'drained'
              : `${String(n)} requests, ${String(traffic.type.length)} answers, ${String(done)} decoded`;
          })
          .toBe('drained');
        await settled(page);
        expect(new Set(traffic.accept)).toEqual(new Set([`${DSF};v=1, application/json;q=0.1`]));
        expect(new Set(traffic.type)).toEqual(new Set([`${DSF};v=1`]));
        const d = await decodes(page);
        expect(d.byRef - start.byRef).toBeGreaterThanOrEqual(1);
        expect(d.retried - start.retried).toBe(0);
        const reads = await page.evaluate(() => window.__bodyReads);
        expect(reads.filter((r) => r.includes(RANGE))).toEqual([]);
        expect(await legend(page, 'a')).toEqual(reference);
      },
    );
  });

  test('e2e:engine-dsf E2 pixels: the DSF chunk draws as the values do', async ({
    page,
    request,
  }, info) => {
    only(info, 'lavapipe');
    test.setTimeout(120_000);
    // Two cold loads of the same view, each in a fresh page: the panel's only data is its request's
    // answer, as DSF by reference, then as JSON values (the decoder disabled before the board opens).
    const run = async (dsf: boolean): Promise<string> => {
      let before: Decodes | null = null;
      let hold: Awaited<ReturnType<typeof holdAfterFirst>> | null = null;
      let traffic = { accept: [] as string[], type: [] as string[] };
      let path = '';
      const ready = async (): Promise<void> => {
        if (!dsf) await page.evaluate(() => window.__dashProbe?.decoder(false));
        hold = await holdAfterFirst(page, DIRECT_QUERY);
        traffic = rangeTraffic(page, DIRECT_QUERY);
        before = await decodes(page);
      };
      await withBootedBoard(page, request, DIRECT, ready, async () => {
        const start = before;
        const h = hold;
        if (start === null || h === null) throw new Error('no start');
        await onEngine(page, 'a');
        await expect(legendRows(page, 'a')).toHaveCount(2);
        await expect.poll(() => traffic.type.length).toBeGreaterThanOrEqual(1);
        expectVisible(h.first());
        expect(traffic.type[0]?.startsWith(dsf ? `${DSF};v=1` : 'application/json')).toBe(true);
        if (dsf) {
          await expect
            .poll(async () => (await decodes(page)).byRef - start.byRef)
            .toBeGreaterThan(0);
        } else {
          expect((await decodes(page)).begun - start.begun).toBe(0);
        }
        path = await stableShot(page, 'a', info, dsf ? 'dsf' : 'values');
        await h.release();
      });
      return path;
    };
    const dsf = await run(true);
    const values = await run(false);
    const r = compareImages(dsf, values, { max: 0.001, tileMax: 0.05 });
    expect(r.code, r.out).toBe(0);
  });

  test('e2e:engine-dsf E3 hover and selection on the DSF chunk', async ({
    page,
    request,
  }, info) => {
    only(info, 'lavapipe');
    test.setTimeout(120_000);
    // Two cold loads of the same view, each in a fresh page (as E2): the
    // JSON values (the decoder disabled), then the DSF chunk by reference, whose hover rows must
    // equal the JSON run's and whose legend Select highlights the key.
    const run = async (dsf: boolean, onData: () => Promise<void>): Promise<void> => {
      let before: Decodes | null = null;
      let hold: Awaited<ReturnType<typeof holdAfterFirst>> | null = null;
      let traffic = { accept: [] as string[], type: [] as string[] };
      const ready = async (): Promise<void> => {
        if (!dsf) await page.evaluate(() => window.__dashProbe?.decoder(false));
        hold = await holdAfterFirst(page, DIRECT_QUERY);
        traffic = rangeTraffic(page, DIRECT_QUERY);
        before = await decodes(page);
      };
      await withBootedBoard(page, request, DIRECT, ready, async () => {
        const start = before;
        const h = hold;
        if (start === null || h === null) throw new Error('no start');
        await onEngine(page, 'a');
        await expect(legendRows(page, 'a')).toHaveCount(2);
        await expect.poll(() => traffic.type.length).toBeGreaterThanOrEqual(1);
        expectVisible(h.first());
        expect(traffic.type[0]?.startsWith(dsf ? `${DSF};v=1` : 'application/json')).toBe(true);
        if (dsf) {
          await expect
            .poll(async () => (await decodes(page)).byRef - start.byRef)
            .toBeGreaterThan(0);
        } else {
          expect((await decodes(page)).begun - start.begun).toBe(0);
        }
        await stableShot(page, 'a', info, dsf ? 'dsf' : 'values');
        await onData();
        await h.release();
      });
    };
    const canvasOf = () => panel(page, 'a').locator('canvas:not([data-retired])');
    const hoverRows = async (): Promise<string> => {
      const box = await canvasOf().boundingBox();
      if (box === null) throw new Error('no canvas box');
      await page.mouse.move(box.x + 5, box.y + 5);
      await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
      const tip = panel(page, 'a').locator('[data-chart-tooltip]');
      await expect(tip).toBeVisible();
      const rows = await tip.innerText();
      await page.mouse.move(0, 0);
      return rows;
    };
    let json = '';
    await run(false, async () => {
      json = await hoverRows();
    });
    // The card says the label that differs, and each row's value of it.
    expect(json).toMatch(/\nseries\nk1\n\S+\nk2\n\S+\n/);
    await run(true, async () => {
      expect(await hoverRows()).toBe(json);
      const canvas = canvasOf();
      // C2c2's S1 check: the legend's Select highlights the key on the next frame.
      await settled(page);
      const none = await canvas.screenshot();
      const toggle = panel(page, 'a').getByRole('button', {
        name: /^Select inspector_two\{series="k1"\}/,
      });
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-pressed', 'true');
      const focus = [1, 3, 5].map((i) => parseInt(colour.dark.focus.slice(i, i + 2), 16));
      await expect
        .poll(
          async () => {
            const s = await canvas.screenshot();
            if (s.equals(none)) return 'unchanged';
            const img = decodePng(s);
            let n = 0;
            for (let i = 0; i < img.px.length; i += 4) {
              const d = Math.max(
                ...[0, 1, 2].map((c) => Math.abs((img.px[i + c] ?? 0) - (focus[c] ?? 0))),
              );
              if (d <= 8) n++;
            }
            return n >= 50 ? 'focused' : `focus pixels ${String(n)}`;
          },
          { timeout: 10_000 },
        )
        .toBe('focused');
    });
  });

  test('e2e:engine-dsf E4 supersede and release', async ({ page, request }, info) => {
    only(info, 'lavapipe');
    test.setTimeout(150_000);
    // A slow answer (800 ms), so each newer window supersedes the request in flight.
    const SLOW: PanelInput[] = [
      { id: 's', title: 'S', text: 'dsf_slow', grid: [0, 0, 12, 8], vis: { kind: 'line' } },
    ];
    // The view's requests of the refresh sequence, in order: the visible run's (covering the
    // window) with how each ended.
    interface Sent {
      readonly body: RangeBody;
      readonly at: number;
      endedAt: number;
      end: 'pending' | 'finished' | 'failed';
    }
    const sent = new Map<Request, Sent>();
    let tracking = false;
    // Every DSF answer of the page (#613): the boot board's too, whose chunks the page-wide range
    // store may still hold after its board closed.
    let dsfAnswers = 0;
    const answered = (): number => dsfAnswers;
    page.on('response', (r) => {
      if (
        new URL(r.url()).pathname === RANGE &&
        (r.headers()['content-type'] ?? '').startsWith(DSF)
      ) {
        dsfAnswers++;
      }
    });
    page.on('request', (r) => {
      const b = new URL(r.url()).pathname === RANGE ? bodyOf(r) : null;
      if (tracking && b?.query === 'dsf_slow') {
        sent.set(r, { body: b, at: Date.now(), endedAt: Infinity, end: 'pending' });
      }
    });
    page.on('requestfinished', (r) => {
      const x = sent.get(r);
      if (x === undefined) return;
      x.end = 'finished';
      x.endedAt = Date.now();
    });
    page.on('requestfailed', (r) => {
      const x = sent.get(r);
      if (x === undefined) return;
      x.end = 'failed';
      x.endedAt = Date.now();
    });
    const ready = (): Promise<void> => Promise.resolve();
    await withBootedBoard(page, request, SLOW, ready, async () => {
      await onEngine(page, 's');
      // The cold load and its background passes have ended.
      await expect(legendRows(page, 's')).not.toHaveCount(0);
      await quiet(page);
      const b0 = await decodes(page);
      const since = Date.now();
      tracking = true;
      // The visible run's requests of the sequence (covering the window at the view's step), in
      // the order sent.
      const runs = (): Sent[] => {
        const all = [...sent.values()].filter((x) => x.body.from <= S_FROM && x.body.to >= S_TO);
        const step = Math.min(...all.map((x) => x.body.step_ms));
        return all.filter((x) => x.body.step_ms === step).sort((a, b) => a.at - b.at);
      };
      // Five Refresh nows in a row (#561), each sending its own visible-run request at once, which
      // supersedes the one in flight (a newer job for the same run cancels the older): the fake
      // answers one fixed grid and the BFF refuses off-grid samples, so the window stays. The next
      // click follows its request, well inside the 800 ms answer.
      const REFRESHES = 5;
      const clicks: number[] = [];
      for (let k = 0; k < REFRESHES; k++) {
        clicks.push(Date.now());
        await refetch(page);
        await expect.poll(() => runs().length, { timeout: 10_000 }).toBe(k + 1);
      }
      // Every decode begun ends (done, failed or aborted); the superseded requests were aborted.
      await expect
        .poll(
          async () => {
            const d = await decodes(page);
            const ended = d.done + d.failed + d.aborted;
            return d.done > b0.done && ended === d.begun ? 'settled' : JSON.stringify(d);
          },
          { timeout: 30_000 },
        )
        .toBe('settled');
      // Exactly one visible-run request per refresh, sent after its click; each but the last was
      // still in flight at the next click and superseded by it, so cancelled in the page (the
      // newer job cancels it just before its own request starts); the last is answered, and no
      // visible-run request follows it (its flanks and ladder do). Every request the page cancelled
      // is cancelled at PulsusDB.
      await expect.poll(() => runs().every((x) => x.end !== 'pending')).toBe(true);
      await quiet(page);
      const rs = runs();
      expect(rs).toHaveLength(REFRESHES);
      rs.forEach((x, k) => {
        expect(x.at).toBeGreaterThanOrEqual(clicks[k] ?? Infinity);
      });
      const superseded = rs.slice(0, -1);
      expect(superseded.map((x, k) => x.endedAt >= (clicks[k + 1] ?? Infinity))).toEqual(
        superseded.map(() => true),
      );
      expect(superseded.map((x) => x.end)).toEqual(superseded.map(() => 'failed'));
      expect(rs.at(-1)?.end).toBe('finished');
      const step = String((rs[0]?.body.step_ms ?? 0) / 1000);
      await expect
        .poll(
          async () =>
            (await fakeRequests(request, { transcript: 'dsf-slow', state: 'cancelled' })).filter(
              (r) =>
                r.receivedAtMs >= since - 1_000 &&
                r.step === step &&
                Number(r.start) * 1000 <= S_FROM &&
                Number(r.end) * 1000 >= S_TO,
            ).length,
          { timeout: 10_000 },
        )
        .toBe(rs.filter((x) => x.end === 'failed').length);
      await expect(panel(page, 's').locator('[data-frame-ready="true"]')).toHaveCount(1);
      // The query cache dropped and collected: the table keeps at most one chunk per answered DSF
      // request (the frame's and the range store's segments), none of a cancelled one. Both are
      // read in the same poll (#613): the range store's ladder may answer more meanwhile.
      const cdp = await page.context().newCDPSession(page);
      await page.evaluate(() => window.__dashProbeQueries?.clear());
      await expect
        .poll(
          async () => {
            await cdp.send('HeapProfiler.collectGarbage');
            await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
            const count = (await chunkStats(page))?.count ?? -1;
            const n = answered();
            return count >= 0 && count <= n
              ? 'within'
              : `${String(count)} chunks, ${String(n)} answers`;
          },
          { timeout: 30_000 },
        )
        .toBe('within');
      // Every owner dropped (#613 review): the frames (a page without charts), the query cache and
      // the range store. Each chunk's array is collected and released: the table returns to its
      // baseline, empty. A broken `chunk-release` keeps them.
      await navigate(page, `/t/demo/boards?refresh=off${ENGINE}`);
      await expect(page.locator('[data-chart-frame]')).toHaveCount(0);
      await page.evaluate(() => {
        window.__dashProbeRangeStore?.dropTenant('demo');
        window.__dashProbeQueries?.clear();
      });
      await expect
        .poll(
          async () => {
            await cdp.send('HeapProfiler.collectGarbage');
            await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
            return (await chunkStats(page))?.count ?? -1;
          },
          { message: 'the table empties once every owner is gone', timeout: 30_000 },
        )
        .toBe(0);
    });
  });

  test('e2e:engine-dsf E4b a decode cancelled after it began releases its request', async ({
    page,
    request,
  }, info) => {
    only(info, 'lavapipe');
    test.setTimeout(120_000);
    // The boot board starts the engine; the stalling panel's stream then sends the DSF header and
    // its first batch, and stalls until cancelled (review r1 #3).
    const STALL: PanelInput[] = [
      { id: 't', title: 'T', text: 'dsf_stall', grid: [0, 0, 12, 8], vis: { kind: 'line' } },
    ];
    let table: ChunkStats | null = null;
    let start: Decodes | null = null;
    const ready = async (): Promise<void> => {
      table = await chunkStats(page);
      start = await decodes(page);
    };
    await withBootedBoard(page, request, STALL, ready, async () => {
      const s0 = start;
      if (s0 === null) throw new Error('no start');
      // The stalling panel's cold run asks for DSF; it begins decoding and stays in flight in the
      // worker.
      await expect
        .poll(async () => (await chunkStats(page))?.inflight, { timeout: 30_000 })
        .toBe(1);
      // The pool has consumed its body bytes (the header and the first batch, credited), so the
      // cancel lands mid-decode, not before the decoding began.
      await expect
        .poll(async () => (await decodes(page)).credited - s0.credited, { timeout: 30_000 })
        .toBeGreaterThan(0);
      expect((await chunkStats(page))?.inflight).toBe(1);
      const before = await decodes(page);
      expect(before.begun - s0.begun).toBe(1);
      // Cancel it: leaving the board (in the page) releases the panel's view, so the range store
      // cancels its jobs; the fetch aborts mid-decode, and the worker drops the request.
      await navigate(page, '/t/demo/boards');
      // The stalled decode is aborted (and any other still reading at the cancel).
      await expect
        .poll(async () => (await decodes(page)).aborted - before.aborted, { timeout: 30_000 })
        .toBeGreaterThanOrEqual(1);
      const t0 = table;
      await expect
        .poll(async () => {
          const c = await chunkStats(page);
          // No request left in flight, and the stalled one left no chunk.
          return c === null
            ? 'none'
            : `${String(c.inflight)} ${String(c.count <= (t0?.count ?? 0))}`;
        })
        .toBe('0 true');
      await expect
        .poll(async () => (await fakeRequests(request, { state: 'cancelled' })).length)
        .toBeGreaterThanOrEqual(1);
    });
  });

  test('e2e:engine-dsf E5b a refused planned object releases the decoded chunk', async ({
    page,
    request,
  }, info) => {
    only(info, 'lavapipe');
    test.setTimeout(120_000);
    // The DSF body's `dash.planned` gets a `value_type` decodePlanned refuses (same length).
    await page.route(`**${RANGE}**`, async (route) => {
      const accept = route.request().headers()['accept'] ?? '';
      if (!accept.includes(DSF)) {
        await route.continue();
        return;
      }
      let res: Awaited<ReturnType<typeof route.fetch>>;
      let body: Buffer;
      try {
        res = await route.fetch();
        body = Buffer.from(await res.body());
      } catch {
        // The page cancelled the request (a newer run superseded it) while it was read.
        return;
      }
      const from = Buffer.from('"value_type":"vector"');
      const at = body.indexOf(from);
      if (at >= 0) Buffer.from('"value_type":"vectoX"').copy(body, at);
      await route.fulfill({ response: res, body });
    });
    await withLineBoard(page, request, LINE, ENGINE, async () => {
      await onEngine(page, 'a');
      await expect.poll(async () => (await chunkStats(page))?.count).toBe(0);
      const before = await decodes(page);
      await refetch(page);
      await expect
        .poll(async () => (await decodes(page)).done - before.done)
        .toBeGreaterThanOrEqual(1);
      await expect(panel(page, 'a').locator('[role="alert"]').first()).toBeVisible();
      // The chunk the worker decoded is released: nothing held, nothing left in the table.
      await expect
        .poll(async () => {
          const c = await chunkStats(page);
          return c === null
            ? 'none'
            : `${String(c.count)} ${String(c.unheld)} ${String(c.inflight)}`;
        })
        .toBe('0 0 0');
    });
  });

  test('e2e:engine-dsf E5 failure and limit', async ({ page, request }, info) => {
    only(info, 'lavapipe');
    test.setTimeout(150_000);
    // The healthy line panel boots the engine; the cut panel then fails after the header.
    const CUT: PanelInput[] = [
      ...LINE,
      { id: 'c', title: 'C', text: 'dsf_cut', grid: [0, 8, 12, 8], vis: { kind: 'line' } },
    ];
    const errorText = (id: string) => panel(page, id).locator('[role="alert"]').first();
    const errorState = (id: string) =>
      panel(page, id)
        .locator('[data-panel-state="error"]')
        .or(panel(page, id).and(page.locator('[data-panel-state="error"]')));
    // The JSON run's error state.
    await withLineBoard(page, request, CUT, '&engine=canvas2d', async () => {
      await expect(errorText('c')).toBeVisible({ timeout: 30_000 });
      await expect(errorState('c')).toHaveCount(1);
    });
    await withLineBoard(page, request, CUT, ENGINE, async () => {
      await onEngine(page, 'a');
      const before = await decodes(page);
      await refetch(page);
      await expect.poll(async () => (await decodes(page)).failed - before.failed).toBe(1);
      // The same error state as the JSON run (the in-band row's class, not a transport cut).
      await expect(errorText('c')).toBeVisible();
      await expect(errorState('c')).toHaveCount(1);
      expect((await decodes(page)).retried - before.retried).toBe(0);
    });
    // Over a B3 limit: the DSF body is refused and retried once as JSON, which draws all series.
    // Once armed, the JSON retry's answer names series k1 `j1` (under new series keys), so the
    // panel shows it, not the data it held before the refresh.
    let armed = false;
    await page.route(`**${RANGE}**`, async (route) => {
      const accept = route.request().headers()['accept'] ?? '';
      if (!accept.includes(DSF)) {
        if (!armed || bodyOf(route.request())?.query !== 'inspector_two') {
          await route.continue();
          return;
        }
        let res: Awaited<ReturnType<typeof route.fetch>>;
        let text: string;
        try {
          res = await route.fetch();
          text = await res.text();
        } catch {
          // The page cancelled the request while it was read.
          return;
        }
        await route.fulfill({
          status: res.status(),
          headers: { 'Content-Type': res.headers()['content-type'] ?? 'application/json' },
          // New series keys too: a series is identified by its key, not its labels.
          body: text
            .replaceAll('"k1"', '"j1"')
            .replace(
              /"key":"([0-9a-f])/g,
              (_m, c: string) => `"key":"${(parseInt(c, 16) ^ 1).toString(16)}`,
            ),
        });
        return;
      }
      const h = Buffer.alloc(64);
      h[0] = 1;
      h[1] = 1;
      h.writeUInt32LE(1, 4);
      h.writeUInt32LE(MAX_PAYLOAD + 8, 8);
      await route.fulfill({ status: 200, headers: { 'Content-Type': `${DSF};v=1` }, body: h });
    });
    await withLineBoard(page, request, LINE, ENGINE, async () => {
      await onEngine(page, 'a');
      const held = panel(page, 'a').getByRole('button', {
        name: /^Select inspector_two\{series="k1"\}/,
      });
      await expect(held).toHaveCount(1);
      const before = await decodes(page);
      armed = true;
      await refetch(page);
      // Each DSF answer of the refresh (the visible run, then any flank) is retried once as JSON,
      // for the limit.
      await expect
        .poll(async () => (await decodes(page)).retriedBy.limit - before.retriedBy.limit)
        .toBeGreaterThanOrEqual(1);
      // The retry's answer is the panel's: its legend lists j1, and the frame draws both series.
      const retried = panel(page, 'a').getByRole('button', {
        name: /^Select inspector_two\{series="j1"\}/,
      });
      await expect(retried).toHaveCount(1);
      await expect(held).toHaveCount(0);
      await expect(legendRows(page, 'a')).toHaveCount(2);
      await expect(panel(page, 'a').locator('[data-frame-ready="true"]')).toHaveCount(1);
      // The frame shows j1 too: its hover rows name it.
      const box = await panel(page, 'a').locator('canvas:not([data-retired])').boundingBox();
      if (box === null) throw new Error('no canvas box');
      await page.mouse.move(box.x + 5, box.y + 5);
      await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
      await expect(panel(page, 'a').locator('[data-chart-tooltip]')).toContainText('j1');
    });
  });

  test('e2e:engine-dsf E6 ST stays JSON', async ({ page, request }, info) => {
    test.skip(engineModeOf(info) !== 'st', 'the lavapipe-st project only');
    test.setTimeout(120_000);
    await withLineBoard(page, request, LINE, '&engine=wasm&mode=st&probe=1', async () => {
      await onEngine(page, 'a');
      await expect(page.locator('html')).toHaveAttribute('data-dash-mode', 'st');
      const traffic = rangeTraffic(page);
      await refetch(page);
      await expect.poll(() => traffic.type.length).toBeGreaterThanOrEqual(1);
      expect(traffic.accept.some((a) => a.includes(DSF))).toBe(false);
      expect(traffic.type.every((t) => t.startsWith('application/json'))).toBe(true);
      await settled(page);
      await expect(legendRows(page, 'a')).toHaveCount(2);
    });
  });
});

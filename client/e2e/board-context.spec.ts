/**
 * `e2e:board-context` (#562, ADR-0075): the context gate against the PulsusDB fake's generated
 * waves, on the http-mode BFF. The flanks wait until no panel or Explore query has fetched for 1 s;
 * the zoom-out ladder waits for an arming gesture or 5 s of an open gate. C1 a cold board sends at
 * most coarse + fine per line text until the gate opens, and no duplicate is in flight; C2 a
 * pointer press in a chart arms the ladder; C3 so does 5 s of idle; C4 a pan before the context
 * loads, after it paints from held data; C5 a board that never goes quiet keeps the gate held, pans
 * still load, and the gate opens once the refresh stops; C6 Explore shares the gate. The page's
 * `data-range-context` and `data-range-ladder` (on the root element) are logged with their times by
 * an init script. Chromium only; each test uses its own days.
 */
import { expect, test, type APIRequestContext, type Page, type TestInfo } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard, type PanelInput } from './boardApi.ts';
import { fakeRequests, isFor, type FakeRequest } from './fake.ts';

const HOUR = 3_600_000;
const DAY = 86_400_000;
/** The days of this spec: September 2025, apart from the overscan and zoom specs'. */
const BASE = Date.UTC(2025, 8, 1);
const iso = (ms: number): string => new Date(ms).toISOString();
/** The slow transcript's answer delay. */
const SLOW_MS = 3_000;
/**
 * The crawl transcript's: longer than the 25 s watched, so a request stays in flight across the
 * refresh ticks (a tick skips a busy panel and refetches it on the next tick, not on landing).
 */
const CRAWL_MS = 28_000;
/**
 * Records are classed by the logged `open` time with this much slack: a context request can reach
 * the fake before the observer logs `open`, and nothing is sent in the quiet second before it.
 */
const SLACK_MS = 50;

/** Day `k` of this test: retries and repeats read only their own records. */
function day(info: TestInfo, k: number): number {
  return BASE + ((info.repeatEachIndex * 3 + info.retry) * 40 + k) * DAY;
}

function boardUrl(uid: string, from: number, to: number, refresh = 'off'): string {
  const e = (ms: number) => encodeURIComponent(iso(ms));
  return `/t/demo/board/${uid}?from=${e(from)}&to=${e(to)}&refresh=${refresh}`;
}

function exploreUrl(q: string, from: number, to: number): string {
  const e = (ms: number) => encodeURIComponent(iso(ms));
  return `/t/demo/explore/metrics?from=${e(from)}&to=${e(to)}&refresh=off&q=${encodeURIComponent(q)}`;
}

async function go(page: Page, url: string): Promise<void> {
  await page.evaluate((u) => {
    history.pushState(null, '', u);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, url);
}

const panel = (page: Page, title: string) =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

const line = (id: string, title: string, text: string, grid: PanelInput['grid']): PanelInput => ({
  id,
  title,
  text,
  grid,
  vis: { kind: 'line' },
});

const WAVE_GRIDS: PanelInput['grid'][] = [
  [0, 0, 6, 4],
  [6, 0, 6, 4],
  [0, 4, 6, 4],
  [6, 4, 6, 4],
];
const waves = (): PanelInput[] =>
  WAVE_GRIDS.map((g, i) =>
    line(`p-${String(i + 1)}`, `Wave ${String(i + 1)}`, `context_wave{p="${String(i + 1)}"}`, g),
  );

/** A test's records lie within this much of its window (pans, flanks and a 1 h window's ladder). */
const NEAR_MS = 12 * HOUR;

/**
 * The fake's `query_range` records of the context transcripts since `sinceMs` around the test's
 * window start `from` (parallel tests use other days), by arrival.
 */
async function records(
  request: APIRequestContext,
  sinceMs: number,
  from: number,
  near = NEAR_MS,
): Promise<FakeRequest[]> {
  const all = await fakeRequests(request, { path: '/api/v1/query_range' });
  return all
    .filter(
      (r) =>
        r.transcript.startsWith('context-') &&
        r.receivedAtMs >= sinceMs &&
        Number(r.start) * 1000 >= from - near &&
        Number(r.end) * 1000 <= from + 2 * near,
    )
    .sort((a, b) => a.receivedAtMs - b.receivedAtMs);
}

const ofText = (rs: readonly FakeRequest[], text: string): FakeRequest[] =>
  rs.filter((r) => r.query.includes(text));

/** A record list for failure messages. */
const show = (rs: readonly FakeRequest[]): string =>
  JSON.stringify(rs.map((r) => [r.query, r.start, r.end, r.step, r.state, r.receivedAtMs]));

/** The finer of a text's foreground steps (coarse, then fine): the view's step. */
const fineStep = (rs: readonly FakeRequest[]): string =>
  String(Math.min(...rs.map((r) => Number(r.step))));

interface CtxEntry {
  readonly t: number;
  readonly ctx: string | null;
  readonly ladder: string | null;
}

/** Logs every change of the root's gate attributes with `Date.now()`, from the first document. */
async function logContext(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __ctx?: { t: number; ctx: string | null; ladder: string | null }[];
    };
    const log: { t: number; ctx: string | null; ladder: string | null }[] = [];
    w.__ctx = log;
    const rec = (): void => {
      const el = document.documentElement;
      const ctx = el.getAttribute('data-range-context');
      const ladder = el.getAttribute('data-range-ladder');
      const last = log.at(-1);
      if (last?.ctx === ctx && last.ladder === ladder) return;
      log.push({ t: Date.now(), ctx, ladder });
    };
    new MutationObserver(rec).observe(document, {
      subtree: true,
      attributes: true,
      attributeFilter: ['data-range-context', 'data-range-ladder'],
    });
  });
}

const ctxLog = (page: Page): Promise<CtxEntry[]> =>
  page.evaluate(() => (window as unknown as { __ctx?: CtxEntry[] }).__ctx ?? []);

/** The time of the first entry matching `f` at or after `sinceMs`; null if none yet. */
async function firstAt(
  page: Page,
  f: (e: CtxEntry) => boolean,
  sinceMs = 0,
): Promise<number | null> {
  return (await ctxLog(page)).find((e) => e.t >= sinceMs && f(e))?.t ?? null;
}

async function waitFor(
  page: Page,
  f: (e: CtxEntry) => boolean,
  timeout: number,
  sinceMs = 0,
): Promise<number> {
  await expect.poll(() => firstAt(page, f, sinceMs), { timeout }).not.toBeNull();
  return (await firstAt(page, f, sinceMs)) ?? 0;
}

const isOpen = (e: CtxEntry): boolean => e.ctx === 'open';
const isHeld = (e: CtxEntry): boolean => e.ctx === 'held';
const isArmed = (e: CtxEntry): boolean => e.ladder === 'armed';

/** The crosshair slider's range: the window of the frame's last `a11y`. */
async function frameWindow(page: Page, title: string): Promise<[number, number]> {
  const s = panel(page, title).getByRole('slider');
  return [
    Number(await s.getAttribute('aria-valuemin')),
    Number(await s.getAttribute('aria-valuemax')),
  ];
}

/** Tuples of `(query, start, end, step)` with two or more records in flight. */
const inflightDuplicates = (rs: readonly FakeRequest[]): string[] => {
  const n = new Map<string, number>();
  for (const r of rs) {
    if (r.state !== 'inflight') continue;
    const k = JSON.stringify([r.query, r.start, r.end, r.step]);
    n.set(k, (n.get(k) ?? 0) + 1);
  }
  return [...n].filter(([, c]) => c > 1).map(([k]) => k);
};

test.describe('e2e:board-context (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== 'chromium', 'chromium only (#562)');
  });

  test('C1 two requests per line text until the context opens; no duplicates', async ({
    page,
    request,
  }, info) => {
    test.setTimeout(90_000);
    const t0 = Date.now();
    const from = day(info, 0);
    const uid = await createBoard(request, `C1 ${crypto.randomUUID()}`, [
      ...waves(),
      line('p-5', 'Slow', 'context_slow', [0, 8, 12, 4]),
    ]);
    try {
      await logContext(page);
      await page.goto(boardUrl(uid, from, from + HOUR));
      const dups: string[] = [];
      const seen: { openAt: number | null } = { openAt: null };
      // Sampled throughout: never two requests of one grid in flight at once.
      await expect
        .poll(
          async () => {
            dups.push(...inflightDuplicates(await records(request, t0, from)));
            seen.openAt ??= await firstAt(page, isOpen);
            return seen.openAt !== null && Date.now() > seen.openAt + 3_000;
          },
          { timeout: 40_000, intervals: [200] },
        )
        .toBe(true);
      expect(dups).toEqual([]);
      const open = seen.openAt ?? 0;
      const rs = await records(request, t0, from);
      const fg = rs.filter((r) => r.receivedAtMs < open - SLACK_MS);
      const ctx = rs.filter((r) => r.receivedAtMs >= open - SLACK_MS);
      for (let i = 1; i <= 4; i++) {
        const text = `context_wave{p="${String(i)}"}`;
        const mine = ofText(fg, `p="${String(i)}"`).filter((r) => r.transcript === 'context-wave');
        expect(mine.length, `${text} before open`).toBeGreaterThan(0);
        expect(mine.length, `${text} before open: ${show(mine)}`).toBeLessThanOrEqual(2);
        for (const r of mine) expect(isFor(r, from, from + HOUR), `${text} ${r.start}`).toBe(true);
        const step = fineStep(mine);
        const steps = new Set(mine.map((r) => r.step));
        const later = ofText(ctx, `p="${String(i)}"`).filter(
          (r) => r.transcript === 'context-wave',
        );
        expect(
          later.some((r) => r.step === step && !isFor(r, from, from + HOUR)),
          `${text}: a flank after open`,
        ).toBe(true);
        for (const r of later) expect(steps.has(r.step), `${text}: no ladder step`).toBe(true);
      }
      const slow = fg.filter((r) => r.transcript === 'context-slow');
      expect(slow.length).toBeGreaterThan(0);
      expect(slow.length).toBeLessThanOrEqual(2);
      const slowDone = Math.max(...slow.map((r) => r.receivedAtMs)) + SLOW_MS;
      expect(open - slowDone).toBeLessThanOrEqual(3_000);
    } finally {
      await deleteBoard(request, uid);
    }
  });

  test('C2 ladder on a gesture', async ({ page, request }, info) => {
    test.setTimeout(90_000);
    const t0 = Date.now();
    const from = day(info, 2);
    const uid = await createBoard(request, `C2 ${crypto.randomUUID()}`, waves());
    try {
      await logContext(page);
      await page.goto(boardUrl(uid, from, from + HOUR));
      const open = await waitFor(page, isOpen, 30_000);
      const atOpen = (await ctxLog(page)).find((e) => e.t === open);
      expect(atOpen?.ladder).toBe('off');
      const fg = (await records(request, t0, from)).filter((r) => r.receivedAtMs < open - SLACK_MS);
      const steps = new Map<number, Set<string>>();
      for (let i = 1; i <= 4; i++) {
        const s = new Set(ofText(fg, `p="${String(i)}"`).map((r) => r.step));
        expect(s.size, `wave ${String(i)} steps at open`).toBeLessThanOrEqual(2);
        steps.set(i, s);
      }
      const pressed = Date.now();
      const frame = panel(page, 'Wave 1').locator('[data-chart-frame]');
      await frame.dispatchEvent('pointerdown');
      await frame.dispatchEvent('pointerup');
      const armedAt = await waitFor(page, isArmed, 2_000);
      expect(armedAt - pressed).toBeLessThanOrEqual(500);
      await expect
        .poll(
          async () => {
            const rs = await records(request, t0, from);
            return [1, 2, 3, 4].every((i) => {
              const before = steps.get(i) ?? new Set<string>();
              return ofText(rs, `p="${String(i)}"`).some(
                (r) => r.receivedAtMs >= pressed && !before.has(r.step),
              );
            });
          },
          { timeout: 3_000, intervals: [100] },
        )
        .toBe(true);
    } finally {
      await deleteBoard(request, uid);
    }
  });

  test('C3 ladder after idle', async ({ page, request }, info) => {
    test.setTimeout(90_000);
    const t0 = Date.now();
    const from = day(info, 4);
    const uid = await createBoard(request, `C3 ${crypto.randomUUID()}`, waves());
    try {
      await logContext(page);
      await page.goto(boardUrl(uid, from, from + HOUR));
      const open = await waitFor(page, isOpen, 30_000);
      expect((await ctxLog(page)).find((e) => e.t === open)?.ladder).toBe('off');
      const fg = (await records(request, t0, from)).filter((r) => r.receivedAtMs < open - SLACK_MS);
      const armedAt = await waitFor(page, isArmed, 12_000);
      expect(armedAt - open).toBeGreaterThanOrEqual(4_500);
      expect(armedAt - open).toBeLessThanOrEqual(8_000);
      await expect
        .poll(
          async () => {
            const rs = await records(request, t0, from);
            return [1, 2, 3, 4].every((i) => {
              const before = new Set(ofText(fg, `p="${String(i)}"`).map((r) => r.step));
              return ofText(rs, `p="${String(i)}"`).some(
                (r) => r.receivedAtMs >= armedAt - SLACK_MS && !before.has(r.step),
              );
            });
          },
          { timeout: 5_000, intervals: [100] },
        )
        .toBe(true);
    } finally {
      await deleteBoard(request, uid);
    }
  });

  test('C4 pan before and after the context', async ({ page, request }, info) => {
    test.setTimeout(90_000);
    const t0 = Date.now();
    const from = day(info, 6);
    const uid = await createBoard(request, `C4 ${crypto.randomUUID()}`, [
      line('p-1', 'Wave', 'context_wave{p="9"}', [0, 0, 12, 4]),
      line('p-2', 'Slow', 'context_slow{p="9"}', [0, 4, 12, 4]),
    ]);
    const wave = (rs: readonly FakeRequest[]) =>
      ofText(rs, 'p="9"').filter((r) => r.transcript === 'context-wave');
    try {
      await logContext(page);
      await page.goto(boardUrl(uid, from, from + HOUR));
      await expect(panel(page, 'Wave')).toHaveAttribute('data-rank', '1', { timeout: 20_000 });
      // Slow is still in flight: the gate is held and Wave's flanks are not fetched.
      expect(await firstAt(page, isOpen)).toBeNull();
      const step = fineStep(wave(await records(request, t0, from)));
      let w = from + HOUR;
      const before = (await records(request, t0, from)).length;
      await page.keyboard.press('BracketRight');
      await expect
        .poll(
          async () =>
            wave((await records(request, t0, from)).slice(before)).some(
              (r) => r.step === step && isFor(r, w, w + HOUR),
            ),
          { timeout: 5_000 },
        )
        .toBe(true);
      await expect
        .poll(() => frameWindow(page, 'Wave'), { timeout: 10_000 })
        .toEqual([w, w + HOUR]);
      await expect(panel(page, 'Wave')).toHaveAttribute('data-rank', '1', { timeout: 10_000 });
      // The gate opens once Slow's new window has landed; Wave's flanks follow.
      const open = await waitFor(page, isOpen, 30_000);
      await expect
        .poll(
          async () => {
            const rs = wave(
              (await records(request, t0, from)).filter((r) => r.receivedAtMs >= open),
            );
            const flanks = rs.filter((r) => r.step === step && !isFor(r, w, w + HOUR));
            return flanks.length > 0 && flanks.every((r) => r.state === 'completed');
          },
          { timeout: 10_000 },
        )
        .toBe(true);
      const mark = (await records(request, t0, from)).length;
      await page.keyboard.press('BracketRight');
      w += HOUR;
      await expect.poll(() => frameWindow(page, 'Wave'), { timeout: 5_000 }).toEqual([w, w + HOUR]);
      await page.waitForTimeout(1_000);
      const after = wave((await records(request, t0, from)).slice(mark));
      for (const r of after) {
        expect(r.step === step && isFor(r, w, w + HOUR), `${r.start}..${r.end}`).toBe(false);
      }
    } finally {
      await deleteBoard(request, uid);
    }
  });

  test('C5 constant refresh starves context, then recovers', async ({ page, request }, info) => {
    test.setTimeout(180_000);
    const t0 = Date.now();
    const from = day(info, 8);
    const uid = await createBoard(request, `C5 ${crypto.randomUUID()}`, [
      line('p-1', 'Wave', 'context_wave{p="10"}', [0, 0, 12, 4]),
      line('p-2', 'Crawl', 'context_crawl', [0, 4, 12, 4]),
    ]);
    const wave = (rs: readonly FakeRequest[]) =>
      ofText(rs, 'p="10"').filter((r) => r.transcript === 'context-wave');
    const crawl = (rs: readonly FakeRequest[]) =>
      rs.filter((r) => r.transcript === 'context-crawl');
    try {
      await logContext(page);
      await page.goto(boardUrl(uid, from, from + HOUR, '10s'));
      await expect(panel(page, 'Wave')).toHaveAttribute('data-rank', '1', { timeout: 20_000 });
      // 25 s of 10 s ticks while Crawl's 28 s answer is in flight: the foreground never goes quiet.
      await page.waitForTimeout(25_000);
      expect(
        await firstAt(page, isOpen),
        `${JSON.stringify(await ctxLog(page))} ${show(await records(request, t0, from))}`,
      ).toBeNull();
      expect((await ctxLog(page)).at(-1)?.ctx).toBe('held');
      for (const r of wave(await records(request, t0, from))) {
        expect(isFor(r, from, from + HOUR), `${r.start}..${r.end} off the window`).toBe(true);
      }
      // A pan while held loads the new window and stays there.
      const w = from + HOUR;
      const before = (await records(request, t0, from)).length;
      await page.keyboard.press('BracketRight');
      await expect
        .poll(
          async () =>
            wave((await records(request, t0, from)).slice(before)).some((r) =>
              isFor(r, w, w + HOUR),
            ),
          { timeout: 5_000 },
        )
        .toBe(true);
      await expect
        .poll(() => frameWindow(page, 'Wave'), { timeout: 10_000 })
        .toEqual([w, w + HOUR]);
      await expect(panel(page, 'Wave')).toHaveAttribute('data-rank', '1', { timeout: 10_000 });
      await page.waitForTimeout(3_000);
      expect(await frameWindow(page, 'Wave')).toEqual([w, w + HOUR]);
      await expect(panel(page, 'Wave')).toHaveAttribute('data-rank', '1');
      // The refresh stops: once Crawl's last request lands, the gate opens and the flanks follow.
      const stopAt = Date.now();
      await go(page, boardUrl(uid, w, w + HOUR, 'off'));
      await expect
        .poll(
          async () => {
            const rs = crawl(await records(request, t0, from));
            return rs.length > 0 && rs.every((r) => r.state !== 'inflight');
          },
          { timeout: 2 * CRAWL_MS + 5_000 },
        )
        .toBe(true);
      const last = Math.max(...crawl(await records(request, t0, from)).map((r) => r.receivedAtMs));
      // Held while Crawl was in flight: the first `open` after it landed.
      const open = await waitFor(page, isOpen, 10_000, last + CRAWL_MS - SLACK_MS);
      expect(open - (last + CRAWL_MS)).toBeLessThanOrEqual(3_000);
      expect(open).toBeGreaterThan(stopAt);
      await expect
        .poll(
          async () =>
            wave((await records(request, t0, from)).filter((r) => r.receivedAtMs >= open)).some(
              (r) => !isFor(r, w, w + HOUR),
            ),
          { timeout: 10_000 },
        )
        .toBe(true);
    } finally {
      await deleteBoard(request, uid);
    }
  });

  test('C6 Explore: gate and gesture', async ({ page, request }, info) => {
    test.setTimeout(90_000);
    const t0 = Date.now();
    const from = day(info, 10);
    const q = 'context_wave{p="11"}';
    // 4 h: at Explore's full width a 1 h window's ladder levels both fall on its own 15 s step, and
    // those of 6 h take more than three requests each, so they aren't prefetched (#811).
    const W = 4 * HOUR;
    // Its 9× ladder level spans 36 h about the window's centre, at 60 s.
    const NEAR_4H = 30 * HOUR;
    const mine = (rs: readonly FakeRequest[]) =>
      ofText(rs, 'p="11"').filter((r) => r.transcript === 'context-wave');
    await logContext(page);
    await page.goto(exploreUrl(q, from, from + W));
    await expect(page.locator('[data-chart-frame][data-frame-ready="true"]')).toHaveCount(1, {
      timeout: 20_000,
    });
    const heldAt = await waitFor(page, isHeld, 10_000);
    const open = await waitFor(page, isOpen, 10_000);
    expect(open - heldAt).toBeLessThanOrEqual(3_000);
    expect((await ctxLog(page)).find((e) => e.t === open)?.ladder).toBe('off');
    const fg = mine(await records(request, t0, from, NEAR_4H)).filter(
      (r) => r.receivedAtMs < open - SLACK_MS,
    );
    expect(fg.length).toBeGreaterThan(0);
    // At most a coarse pass and two requests of four buckets (#811).
    expect(fg.length, show(fg)).toBeLessThanOrEqual(3);
    for (const r of fg) expect(isFor(r, from, from + W)).toBe(true);
    const step = fineStep(fg);
    const steps = new Set(fg.map((r) => r.step));
    await expect
      .poll(
        async () =>
          mine(await records(request, t0, from, NEAR_4H)).some(
            (r) =>
              r.receivedAtMs >= open - SLACK_MS && r.step === step && !isFor(r, from, from + W),
          ),
        { timeout: 5_000 },
      )
      .toBe(true);
    const pressed = Date.now();
    const frame = page.locator('[data-chart-frame]').first();
    await frame.dispatchEvent('pointerdown');
    await frame.dispatchEvent('pointerup');
    const armedAt = await waitFor(page, isArmed, 2_000);
    expect(armedAt - pressed).toBeLessThanOrEqual(500);
    await expect
      .poll(
        async () =>
          mine(await records(request, t0, from, NEAR_4H)).some(
            (r) => r.receivedAtMs >= pressed && !steps.has(r.step),
          ),
        { timeout: 3_000 },
      )
      .toBe(true);
  });
});

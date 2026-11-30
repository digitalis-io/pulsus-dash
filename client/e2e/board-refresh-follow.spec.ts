/**
 * `e2e:board-refresh-follow` (ADR-0048): the refresh follow on a board of real-shaped panels, on
 * the http-mode BFF against the PulsusDB fake. Four stats and two line charts over the last
 * 15 minutes with a 10 s auto-refresh, through the range store; the fake answers on each request's
 * own step grid (`--clip-grid`) from a function of time, after 150, 600 or 1 100 ms, so a refresh's
 * answers come in one by one as they do from a real data source.
 *
 * F1: on a refresh every chart glides, and all start in the same animation frame, after the last
 * answer: each passes through windows between the old and the new one for most of the 350 ms
 * glide, in order, at the same width. F2: a chart under the pointer stays where it is while the
 * others glide (the hover is not dropped when its panel's answer comes in) and glides when the
 * pointer leaves. Neither shows a stale hatch in any frame: a refresh over drawn answers holds them.
 *
 * F3 (the Motion preference, VL-016 as amended): with the system emulated as reduce, the user menu's
 * Motion Full makes a refresh glide and Motion Reduced makes it cut, set on the open page (no
 * reload).
 *
 * ADR-0055 (a line whose answer takes 4.5 s, longer than the 3 s hold): F4 the chart holds its
 * window until the answer lands, then glides with it, with no hatch; F5 under reduced motion the
 * refresh holds the drawn answer too, then cuts to the new window and its answer in one frame, with
 * no hatch in any frame.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard, type PanelInput } from './boardApi.ts';
import { open, T } from './helpers.ts';

const MIN = 60_000;
const SHIFT = 10_000;
const OLD = `${String(T - 15 * MIN)}:${String(T)}`;
const NEW = `${String(T + SHIFT - 15 * MIN)}:${String(T + SHIFT)}`;

const stat = (id: string, title: string, text: string, x: number): PanelInput => ({
  id,
  title,
  text,
  grid: [x, 0, 3, 4],
  vis: { kind: 'stat' },
});
const line = (id: string, title: string, text: string, x: number): PanelInput => ({
  id,
  title,
  text,
  grid: [x, 4, 6, 7],
  vis: { kind: 'line' },
});

const PANELS: readonly PanelInput[] = [
  stat('s-1', 'Fast stat', 'refresh_follow_fast{p="s1"}', 0),
  stat('s-2', 'Fast stat 2', 'refresh_follow_fast{p="s2"}', 3),
  stat('s-3', 'Mid stat', 'refresh_follow_mid{p="s3"}', 6),
  stat('s-4', 'Mid stat 2', 'refresh_follow_mid{p="s4"}', 9),
  line('l-1', 'Mid line', 'refresh_follow_mid{p="l1"}', 0),
  line('l-2', 'Slow line', 'refresh_follow_slow{p="l2"}', 6),
];
const TITLES = PANELS.map((p) => p.title);

const frameOf = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) })
    .locator('[data-chart-frame]');

/** One row per animation frame: each chart's drawn window (`data-view`), by panel title. */
type Row = Record<string, string | null>;

async function startSampling(page: Page): Promise<void> {
  await page.evaluate(() => {
    const rows: Record<string, string | null>[] = [];
    const w = window as unknown as { __rows?: unknown; __stop?: () => void };
    w.__rows = rows;
    let on = true;
    w.__stop = () => {
      on = false;
    };
    const tick = (): void => {
      if (!on) return;
      const row: Record<string, string | null> = {};
      let hatched = 0;
      for (const host of document.querySelectorAll<HTMLElement>('[data-chart-frame]')) {
        const title = host.closest('[data-panel]')?.querySelector('h3')?.textContent ?? '';
        row[title] = host.dataset['view'] ?? null;
        hatched += host.querySelectorAll('[data-stale-span]').length;
      }
      row['__hatched'] = String(hatched);
      row['__t'] = String(performance.now());
      rows.push(row);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

async function stopSampling(page: Page): Promise<Row[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __rows?: Row[]; __stop?: () => void };
    w.__stop?.();
    return w.__rows ?? [];
  });
}

const fromOf = (v: string | null | undefined): number => Number((v ?? 'NaN:NaN').split(':')[0]);

/** A chart's glide in `rows`: the first frame off the old window and the first at the new one. */
function glideOf(rows: readonly Row[], title: string): { start: number; end: number } {
  const start = rows.findIndex((r) => r[title] !== OLD);
  const end = rows.findIndex((r) => r[title] === NEW);
  return { start, end };
}

/** Frames between the windows, in order and at the same width. */
/** Sets the user menu's Motion preference on the open page. */
async function setMotion(page: Page, choice: 'Follow system' | 'Full' | 'Reduced'): Promise<void> {
  await page.getByRole('button', { name: /user menu/ }).click();
  const group = page.getByRole('menu').getByRole('group', { name: 'Motion', exact: true });
  await group.getByRole('menuitemradio', { name: choice, exact: true }).click();
  await expect(page.getByRole('menu')).toBeHidden();
  // The pointer leaves the menu's place, over a panel: a chart under the pointer would hold (F2).
  await page.mouse.move(2, 2);
}

function checkGlide(rows: readonly Row[], title: string, least: number): void {
  const views = rows.map((r) => r[title]).filter((v): v is string => v !== null);
  const from = views.map(fromOf);
  const between = new Set(from.filter((f) => f > T - 15 * MIN && f < T + SHIFT - 15 * MIN));
  expect(between.size, `${title}: frames between the windows`).toBeGreaterThanOrEqual(least);
  for (let i = 1; i < from.length; i++) {
    expect(from[i] ?? NaN, `${title}: in order`).toBeGreaterThanOrEqual(from[i - 1] ?? NaN);
  }
  for (const v of views) {
    const [f, t] = v.split(':').map(Number);
    expect((t ?? NaN) - (f ?? NaN), `${title}: same width`).toBeCloseTo(15 * MIN, 0);
  }
}

test.describe('e2e:board-refresh-follow (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 1200 } });

  let uid: string | null = null;
  test.beforeEach(async ({ page, request }) => {
    uid = await createBoard(request, `Refresh follow ${crypto.randomUUID()}`, PANELS);
    await open(page, `/t/demo/board/${uid}?from=now-15m&to=now&refresh=10s`);
    for (const t of TITLES) {
      await expect(frameOf(page, t)).toHaveAttribute('data-frame-ready', 'true', {
        timeout: 20_000,
      });
      await expect(frameOf(page, t)).toHaveAttribute('data-view', OLD);
    }
  });
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('F1 every chart glides, together, after the last answer', async ({ page, browserName }) => {
    test.setTimeout(90_000);
    await startSampling(page);
    // The clock moves on; the next 10 s tick resolves `now` there.
    await page.clock.setFixedTime(T + SHIFT);
    for (const t of TITLES) {
      await expect(frameOf(page, t)).toHaveAttribute('data-view', NEW, { timeout: 20_000 });
    }
    await page.waitForTimeout(300);
    const rows = await stopSampling(page);
    const glides = TITLES.map((t) => ({ t, ...glideOf(rows, t) }));
    for (const g of glides) {
      expect(g.start, `${g.t}: glides`).toBeGreaterThan(0);
      expect(g.end, `${g.t}: lands`).toBeGreaterThan(g.start);
    }
    // One start for all: the charts whose answers came first waited for the slowest (a frame of
    // slack for a summary that lands in the next animation frame).
    const starts = glides.map((g) => g.start);
    expect(Math.max(...starts) - Math.min(...starts), JSON.stringify(glides)).toBeLessThanOrEqual(
      1,
    );
    // WebKit's headless software canvas draws few frames of a board in the 350 ms glide (as for
    // `e2e:chart-refresh`): at least one between the windows there.
    for (const t of TITLES) checkGlide(rows, t, browserName === 'webkit' ? 1 : 5);
    // A refresh over drawn answers never hatches: no frame shows a stale span while it loads.
    const hatchedFrames = rows.filter((r) => r['__hatched'] !== '0').length;
    expect(hatchedFrames, 'frames with a stale hatch').toBe(0);
  });

  test('F2 a chart under the pointer waits for it to leave', async ({ page }) => {
    test.setTimeout(90_000);
    const held = frameOf(page, 'Slow line');
    const box = await held.locator('[role="slider"]').boundingBox();
    if (box === null) throw new Error('no plot');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await startSampling(page);
    await page.clock.setFixedTime(T + SHIFT);
    for (const t of TITLES.filter((x) => x !== 'Slow line')) {
      await expect(frameOf(page, t)).toHaveAttribute('data-view', NEW, { timeout: 20_000 });
    }
    // Its own answer is in by now (1.1 s): the chart under the pointer has not moved.
    await page.waitForTimeout(1_500);
    await expect(held).toHaveAttribute('data-view', OLD);
    // The pointer leaves: it glides.
    await page.mouse.move(box.x + box.width / 2, 2);
    await expect(held).toHaveAttribute('data-view', NEW, { timeout: 5_000 });
    const rows = await stopSampling(page);
    checkGlide(rows, 'Slow line', 1);
  });

  for (const [choice, moves] of [
    ['Full', 'glides'],
    ['Reduced', 'cuts'],
  ] as const) {
    test(`F3 under a reduce system, Motion ${choice} ${moves}`, async ({ page }) => {
      test.setTimeout(90_000);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await setMotion(page, choice);
      await expect(page.locator('html')).toHaveAttribute(
        'data-motion',
        choice === 'Full' ? 'full' : 'reduced',
      );
      await startSampling(page);
      await page.clock.setFixedTime(T + SHIFT);
      for (const t of TITLES) {
        await expect(frameOf(page, t)).toHaveAttribute('data-view', NEW, { timeout: 20_000 });
      }
      await page.waitForTimeout(300);
      const rows = await stopSampling(page);
      for (const t of ['Mid line', 'Slow line']) {
        if (choice === 'Full') {
          checkGlide(rows, t, 3);
        } else {
          const between = rows
            .map((r) => fromOf(r[t]))
            .filter((f) => f > T - 15 * MIN && f < T + SHIFT - 15 * MIN);
          expect(between, `${t}: no frame between the windows (a cut)`).toEqual([]);
        }
      }
    });
  }
});

const LATE: readonly PanelInput[] = [line('l-3', 'Late line', 'refresh_follow_late{p="l3"}', 0)];

/** The wall-clock times (ms) of the range requests the page sends from now on. */
function rangeRequests(page: Page): number[] {
  const at: number[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/query/promql/range')) at.push(Date.now());
  });
  return at;
}

/**
 * A sampled row's time on this process's clock (ms): its `performance.now()` plus the page's offset
 * (the page's `Date` and time origin are the fixed clock's, so the offset is measured here).
 */
async function wallOf(page: Page, row: Row | undefined): Promise<number> {
  const before = Date.now();
  const now = await page.evaluate(() => performance.now());
  const offset = (before + Date.now()) / 2 - now;
  return offset + Number(row?.['__t']);
}

test.describe('e2e:board-refresh-follow slow answer (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 1200 } });

  let uid: string | null = null;
  async function openLate(page: Page, request: Parameters<typeof createBoard>[0]): Promise<void> {
    uid = await createBoard(request, `Refresh follow late ${crypto.randomUUID()}`, LATE);
    await open(page, `/t/demo/board/${uid}?from=now-15m&to=now&refresh=10s`);
    await expect(frameOf(page, 'Late line')).toHaveAttribute('data-frame-ready', 'true', {
      timeout: 20_000,
    });
    await expect(frameOf(page, 'Late line')).toHaveAttribute('data-view', OLD);
  }
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('F4 an answer slower than the hold glides when it lands', async ({ page, request }) => {
    test.setTimeout(90_000);
    await openLate(page, request);
    await startSampling(page);
    const sent = rangeRequests(page);
    await page.clock.setFixedTime(T + SHIFT);
    await expect(frameOf(page, 'Late line')).toHaveAttribute('data-view', NEW, { timeout: 25_000 });
    await page.waitForTimeout(300);
    const rows = await stopSampling(page);
    const { start } = glideOf(rows, 'Late line');
    expect(start, 'glides').toBeGreaterThan(0);
    // Held until the answer (4.5 s after the tick's request), not let go at the 3 s hold without it.
    const started = await wallOf(page, rows[start]);
    expect(started - Math.min(...sent), 'the glide starts with the answer').toBeGreaterThan(4_000);
    checkGlide(rows, 'Late line', 5);
    const hatchedFrames = rows.filter((r) => r['__hatched'] !== '0').length;
    expect(hatchedFrames, 'frames with a stale hatch').toBe(0);
  });

  test('F5 reduced motion: held, then one cut, never hatched', async ({ page, request }) => {
    test.setTimeout(90_000);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openLate(page, request);
    await startSampling(page);
    const sent = rangeRequests(page);
    await page.clock.setFixedTime(T + SHIFT);
    await expect(frameOf(page, 'Late line')).toHaveAttribute('data-view', NEW, { timeout: 25_000 });
    await page.waitForTimeout(300);
    const rows = await stopSampling(page);
    const { start, end } = glideOf(rows, 'Late line');
    // One frame from the old window to the new one, when the answer is in.
    expect(end, 'cuts').toBe(start);
    const cut = await wallOf(page, rows[start]);
    expect(cut - Math.min(...sent), 'the cut comes with the answer').toBeGreaterThan(4_000);
    const hatchedFrames = rows.filter((r) => r['__hatched'] !== '0').length;
    expect(hatchedFrames, 'frames with a stale hatch').toBe(0);
  });
});

/**
 * Board PromQL panels against the PulsusDB fake through the http-mode BFF (plan #64 Part A §5.2,
 * A.3): auto-vis and the saved override, visible-only queries, cancellation, Open in Explore,
 * refresh under an absolute window (#101) and the panel states. Each browser uses its own days, so
 * the fake's records of parallel projects never match each other's; no test resets the fake.
 */
import { expect, test, type APIRequestContext, type Page, type TestInfo } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { covering, runShift, type FakeRequest } from './fake.ts';
import { searchOf, timeTrigger } from './helpers.ts';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const W1 = Date.UTC(2026, 1, 1);
/**
 * The window the fake's data transcripts were recorded on (Explore's `W0`): a transcript with
 * samples answers only a window that holds them, so the rows that draw data use it.
 */
const W0 = Date.UTC(2026, 0, 1);
const HIST = 'sum by (le) (rate(http_request_duration_seconds_bucket[5m]))';

/** The project's index among the three browsers. */
function idx(info: TestInfo): number {
  return Math.max(0, ['chromium', 'firefox', 'webkit'].indexOf(info.project.name));
}

/** The start of this browser's day `k` (a 1 h window from it is the test's own). */
function day(info: TestInfo, k: number): number {
  return W1 + (idx(info) * 20 + k) * DAY;
}

const iso = (ms: number): string => new Date(ms).toISOString();

function boardUrl(uid: string, from: number, to: number = from + HOUR): string {
  const e = (ms: number) => encodeURIComponent(iso(ms));
  return `/t/demo/board/${uid}?from=${e(from)}&to=${e(to)}&refresh=off`;
}

const panel = (page: Page, title: string) =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

/** The ids of the panels that intersect the viewport vertically. */
function onScreen(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('[data-panel]')]
      .filter((p) => {
        const r = p.getBoundingClientRect();
        return r.bottom > 0 && r.top < window.innerHeight;
      })
      .map((p) => p.dataset['panel'] ?? ''),
  );
}

/** The requests that cover the 1 h window from `from` (bucket-aligned runs of the range store, #304). */
function queries(
  request: APIRequestContext,
  from: number,
  to: number = from + HOUR,
): Promise<FakeRequest[]> {
  return covering(request, from, to);
}

const settle = (page: Page) => page.waitForTimeout(1_000);

test.describe('e2e:board-promql (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  test('e2e:board-promql-panels', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    const from = W0;
    const title = `E1 ${info.project.name} ${crypto.randomUUID()}`;
    // Wide enough that a new 6-column panel gets the 5 s step the histogram transcript is on.
    await page.setViewportSize({ width: 1920, height: 1080 });
    let uid: string | null = null;
    try {
      await page.goto('/t/demo/boards');
      await page.locator('html[data-shell-ready="true"]').waitFor();
      await page.getByRole('button', { name: 'New board' }).click();
      const create = page.getByRole('dialog', { name: 'New board' });
      await create.getByRole('textbox', { name: 'Name' }).fill(title);
      await create.getByRole('button', { name: 'Create' }).click();
      await expect(page.getByRole('button', { name: 'Save' })).toBeVisible();
      uid = new URL(page.url()).pathname.split('/').at(-1) ?? null;
      if (uid === null) throw new Error('no uid');
      await page.goto(boardUrl(uid, from));
      await page.getByRole('button', { name: 'Edit board' }).click();
      const editor = page.getByRole('dialog', { name: 'Edit panel' });
      const texts = ['http_requests_total', HIST, 'node_memory_free_bytes'];
      for (const [i, text] of texts.entries()) {
        await page.getByRole('button', { name: 'Add panel', exact: true }).click();
        await editor.getByRole('textbox', { name: 'Title' }).fill(`P${String(i + 1)}`);
        await editor.getByRole('textbox', { name: 'Query' }).click();
        await page.keyboard.insertText(text);
        await page.keyboard.press('Shift+Enter');
        await editor.getByRole('button', { name: 'Done' }).click();
        await expect(editor).toBeHidden();
      }
      // Check 1: what the fake answered, then the panels' auto-vis.
      for (const q of ['rate(http_requests_total[1m])', HIST, 'node_memory_free_bytes']) {
        await expect
          .poll(async () =>
            (await queries(request, from)).some((r) => r.query === q && r.state === 'completed'),
          )
          .toBe(true);
      }
      for (const t of ['P1', 'P2', 'P3']) {
        await expect(panel(page, t)).toHaveAttribute('data-panel-state', 'frame');
        await expect(panel(page, t)).toHaveAttribute('data-vis', 'auto');
      }
      await expect(panel(page, 'P1')).toHaveAttribute('data-panel-vis', 'line');
      await expect(panel(page, 'P2')).toHaveAttribute('data-panel-vis', 'heatmap');
      await expect(panel(page, 'P3')).toHaveAttribute('data-panel-vis', 'line');
      // #64 Part B: a line panel shows its legend by default.
      await expect(panel(page, 'P1').locator('[data-panel-legend]')).toBeVisible();

      // The override, saved with the panel.
      await page.getByRole('button', { name: 'Panel menu: P1' }).click();
      await page.getByRole('menuitem', { name: 'Edit panel' }).click();
      await editor.getByRole('button', { name: /Visualisation$/ }).click();
      await page.getByRole('option', { name: 'Stat', exact: true }).click();
      await editor.getByRole('button', { name: 'Done' }).click();
      await expect(editor).toBeHidden();
      const vis = { P1: 'stat', P2: 'heatmap', P3: 'line' };
      for (const [t, v] of Object.entries(vis)) {
        await expect(panel(page, t)).toHaveAttribute('data-panel-vis', v);
      }
      await page.keyboard.press('ControlOrMeta+S');
      await expect(page.getByRole('status', { name: 'Save status' })).toHaveText('Saved');
      await page.reload();
      await expect(page.getByRole('button', { name: 'Edit board' })).toBeVisible();
      await expect(page.locator('[data-panel] h3')).toHaveText(['P1', 'P2', 'P3']);
      const after = { P1: ['stat', 'stat'], P2: ['auto', 'heatmap'], P3: ['auto', 'line'] };
      for (const [t, [saved, drawn]] of Object.entries(after)) {
        await expect(panel(page, t)).toHaveAttribute('data-vis', saved ?? '');
        await expect(panel(page, t)).toHaveAttribute('data-panel-vis', drawn ?? '');
      }
      await page.getByRole('button', { name: 'Panel menu: P1' }).click();
      await page.getByRole('menuitem', { name: 'Edit panel' }).click();
      await expect(editor.getByRole('button', { name: /Visualisation$/ })).toContainText('Stat');
    } finally {
      await deleteBoard(request, uid);
    }
  });

  test('e2e:board-visible-only', async ({ page, request }, info) => {
    test.setTimeout(90_000);
    // Day 6: days 1–3 of February are Explore's `empty_metric` windows (e2e:explore-refresh).
    const from = day(info, 6) + runShift(info);
    const panels = Array.from({ length: 30 }, (_, k) => {
      const i = k + 1;
      return {
        id: `p-${String(i)}`,
        title: `Panel ${String(i)}`,
        // An empty answer fits any window, so each browser counts in its own (W0 is shared). Each
        // panel its own text: panels of one query share their requests (the range store, #304).
        text: `empty_metric{p="${String(i)}"}`,
        grid: [4 * ((i - 1) % 3), 8 * Math.floor((i - 1) / 3), 4, 8] as [
          number,
          number,
          number,
          number,
        ],
      };
    });
    let uid: string | null = null;
    try {
      uid = await createBoard(request, `E2 ${info.project.name} ${crypto.randomUUID()}`, panels);
      await page.goto(boardUrl(uid, from));
      await expect(page.locator('[data-frame-ready="true"]')).toHaveCount(6);
      await settle(page);
      const v1 = await onScreen(page);
      expect(v1).toHaveLength(6);
      expect(await queries(request, from)).toHaveLength(6);
      await page.evaluate(() => {
        window.scrollBy(0, window.innerHeight);
      });
      await settle(page);
      const v2 = await onScreen(page);
      expect(v2.filter((id) => !v1.includes(id)).length).toBeGreaterThan(0);
      for (const id of v2) {
        await expect(page.locator(`[data-panel="${id}"] [data-frame-ready="true"]`)).toHaveCount(1);
      }
      await settle(page);
      const union = new Set([...v1, ...v2]);
      expect(await queries(request, from)).toHaveLength(union.size);
      await page.evaluate(() => {
        window.scrollTo(0, 0);
      });
      await settle(page);
      expect(await queries(request, from)).toHaveLength(union.size);
    } finally {
      await deleteBoard(request, uid);
    }
  });

  test('e2e:board-cancel', async ({ page, request }, info) => {
    // C has its own transcript (slow-final-<browser>.json, matched on its start): a series that A
    // and B never answer. The windows are fixed for it, so each run reads only the records it made
    // (after t0): a repeat or a retry is independent, two copies running at once are not (repeat
    // this test with --workers=1).
    // A day apart (#304): adjacent windows share the range store's buckets, so a step would keep
    // what the next window still needs; whole days share none.
    const A = day(info, 2);
    const B = A + DAY;
    const C = B + DAY;
    const panels = [0, 4, 8].map((x, i) => ({
      id: `p-${String(i + 1)}`,
      title: `Slow ${String(i + 1)}`,
      // Each panel its own text: panels of one query share their requests (#304).
      text: `slow_metric{p="${String(i + 1)}"}`,
      grid: [x, 0, 4, 8] as [number, number, number, number],
    }));
    let uid: string | null = null;
    try {
      const t0 = Date.now();
      const slow = async (start: number) =>
        (await queries(request, start)).filter(
          (r) => r.query.startsWith('slow_metric') && r.receivedAtMs >= t0,
        );
      uid = await createBoard(request, `E3 ${info.project.name} ${crypto.randomUUID()}`, panels);
      await page.goto(boardUrl(uid, A));
      await expect
        .poll(async () => (await slow(A)).filter((r) => r.state === 'inflight').length, {
          intervals: [50],
        })
        .toBe(3);
      // Both steps happen in the page, 100 ms apart (under the 200 ms of E3), so neither waits on
      // the runner or on reading the fake back. A's queries are held (2 s) and in flight. The
      // windows are a day apart, so each step is a URL change (the keys step by one window, #304).
      const steps = await page.evaluate(
        async ([b, c, gapMs]) => {
          const go = (u: string): void => {
            history.pushState(null, '', u);
            window.dispatchEvent(new PopStateEvent('popstate'));
          };
          const t0 = performance.now();
          go(b);
          await new Promise((r) => setTimeout(r, gapMs));
          go(c);
          return performance.now() - t0;
        },
        [boardUrl(uid, B), boardUrl(uid, C), 100] as const,
      );
      expect(steps).toBeLessThan(200);
      // The outcomes, read back with time to spare: every superseded query (A's three, and any of
      // B's that left before the second step) was cancelled, and only C's three completed.
      const states = async (start: number) => (await slow(start)).map((r) => r.state);
      await expect
        .poll(
          async () => ({
            a: await states(A),
            bCancelled: (await states(B)).every((st) => st === 'cancelled'),
            c: await states(C),
            cFrom: [...new Set((await slow(C)).map((r) => r.transcript))],
          }),
          { timeout: 10_000 },
        )
        .toEqual({
          a: ['cancelled', 'cancelled', 'cancelled'],
          bCancelled: true,
          c: ['completed', 'completed', 'completed'],
          cFrom: [`slow-final-${info.project.name}`],
        });
      // Each panel drew C's answer: the engine's summary (the chart's label, set from the frame it
      // drew) has C's one series, 7 then 42, which A and B's transcript does not have.
      for (const p of panels) {
        const chart = panel(page, p.title).locator('[data-chart-frame]');
        await expect(chart).toHaveAttribute('data-frame-ready', 'true', { timeout: 10_000 });
        await expect(chart.locator('canvas')).toHaveAttribute(
          'aria-label',
          new RegExp(`^${p.title}: .*, 1 series, .*\\. Min 7, max 42, last 42\\.$`),
        );
      }
      expect(searchOf(page)['from']).toBe(iso(C));
      await expect(timeTrigger(page)).toBeVisible();
    } finally {
      await deleteBoard(request, uid);
    }
  });

  test('e2e:board-open-in-explore', async ({ page, request }, info) => {
    const from = W0;
    const from24 = day(info, 3);
    const mix =
      'avg_over_time(node_memory_free_bytes[$__interval]) + rate(http_requests_total[$__rate_interval])';
    let uid: string | null = null;
    try {
      uid = await createBoard(request, `E4 ${info.project.name} ${crypto.randomUUID()}`, [
        { id: 'p-1', title: 'Requests', text: 'http_requests_total', grid: [0, 0, 6, 8] },
        { id: 'p-2', title: 'Mix', text: mix, grid: [0, 8, 12, 8] },
      ]);
      // Case 1: 1 h; the link carries the raw text (expanded is before the rate rewrite).
      await page.goto(boardUrl(uid, from));
      await expect(panel(page, 'Requests')).toHaveAttribute('data-panel-state', 'frame');
      await page.getByRole('button', { name: 'Panel menu: Requests' }).click();
      await page.getByRole('menuitem', { name: 'Open in Explore' }).click();
      await expect.poll(() => new URL(page.url()).pathname).toBe('/t/demo/explore/metrics');
      expect(searchOf(page)['q']).toBe('http_requests_total');
      expect([searchOf(page)['from'], searchOf(page)['to']]).toEqual([iso(from), iso(from + HOUR)]);
      await expect(page.getByRole('textbox', { name: 'PromQL query' })).toHaveText(
        'http_requests_total',
      );

      // Case 2: 24 h on a 12-column body (961–1 440 px, two points per px): step 30 s, so [30s] and
      // [1m] (#303).
      await page.goto(boardUrl(uid, from24, from24 + DAY));
      await expect(page.getByRole('link', { name: 'Open in Explore: Mix' })).toBeVisible();
      const mixSent = async (): Promise<string> =>
        (await queries(request, from24, from24 + DAY)).find((x) =>
          x.query.startsWith('avg_over_time(node_memory_free_bytes['),
        )?.query ?? '';
      // The server substituted the macros at the panel's step.
      await expect.poll(mixSent).toMatch(/\[30s\].*\[1m\]/);
      const sent = await mixSent();
      await page.getByRole('button', { name: 'Panel menu: Mix' }).click();
      await page.getByRole('menuitem', { name: 'Open in Explore' }).click();
      await expect.poll(() => new URL(page.url()).pathname).toBe('/t/demo/explore/metrics');
      expect(searchOf(page)['q']).toBe(sent);
      await expect(page.getByRole('textbox', { name: 'PromQL query' })).toHaveText(sent);
    } finally {
      await deleteBoard(request, uid);
    }
  });

  test('e2e:board-refresh', async ({ page, request }, info) => {
    const R = day(info, 4) + runShift(info);
    let uid: string | null = null;
    const done = async () =>
      (await covering(request, R, R + HOUR, { state: 'completed' })).filter((r) =>
        r.query.startsWith('empty_metric'),
      ).length;
    try {
      uid = await createBoard(request, `E5 ${info.project.name} ${crypto.randomUUID()}`, [
        // Two texts: panels of one query share their requests (#304).
        { id: 'p-1', title: 'Empty 1', text: 'empty_metric{p="1"}', grid: [0, 0, 6, 8] },
        { id: 'p-2', title: 'Empty 2', text: 'empty_metric{p="2"}', grid: [6, 0, 6, 8] },
      ]);
      await page.goto(boardUrl(uid, R));
      await expect.poll(done).toBe(2);
      await page.getByRole('button', { name: 'Refresh now' }).click();
      await expect.poll(done).toBe(4);
    } finally {
      await deleteBoard(request, uid);
    }
  });

  test('e2e:board-states', async ({ page, request }, info) => {
    const from = day(info, 5) + runShift(info);
    let uid: string | null = null;
    try {
      uid = await createBoard(request, `E6 ${info.project.name} ${crypto.randomUUID()}`, [
        // Per step (#543): the truncated transcript answers the text as written.
        { id: 'p-1', title: 'Top', text: 'topk(1000, up)', grid: [0, 0, 6, 8], rankBy: 'step' },
        { id: 'p-2', title: 'Broad', text: '{__name__=~".+"}', grid: [6, 0, 6, 8] },
        {
          id: 'p-3',
          title: 'Parse',
          text: 'rate(http_server_duration_bucket{service="checkout"[5m])',
          grid: [0, 8, 6, 8],
        },
        { id: 'p-4', title: 'Empty', text: '', grid: [6, 8, 6, 8] },
      ]);
      await page.goto(boardUrl(uid, from));
      await page.getByRole('button', { name: 'Partial data: Top' }).click();
      await expect(page.getByRole('status', { name: 'Query notices' })).toContainText(
        'results truncated due to limit',
      );
      await page.keyboard.press('Escape');
      await expect(panel(page, 'Broad').getByRole('alert')).toBeVisible();
      await expect(
        panel(page, 'Broad').getByRole('button', { name: 'Narrow the time range' }),
      ).toBeVisible();
      await expect(panel(page, 'Parse').getByRole('alert')).toHaveText(/\(line 1, column \d+\)$/);
      await expect(panel(page, 'Empty').getByText('Add a query')).toBeVisible();
      // Three requests: the empty panel sends none.
      await expect.poll(async () => (await queries(request, from)).length).toBe(3);
      await page.waitForTimeout(500);
      expect(await queries(request, from)).toHaveLength(3);
    } finally {
      await deleteBoard(request, uid);
    }
  });
});

test.describe('e2e:lazy-load promql board', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  // #752 review r1: a board never seen starts the PromQL language at route start (#649), so its
  // chunk is requested before the board's own read, not after the board answers.
  test('a cold PromQL board requests its language before the board', async ({
    page,
    request,
  }, info) => {
    const events: string[] = [];
    page.on('request', (r) => {
      const path = new URL(r.url()).pathname;
      if (/^\/assets\/editor-(?!ui-)[^/]+\.js$/.test(path)) events.push('language');
      if (r.method() === 'GET' && /^\/api\/dash\/v1\/boards\/[^/]+$/.test(path))
        events.push('board');
    });
    let uid: string | null = null;
    try {
      uid = await createBoard(request, `LL ${info.project.name} ${crypto.randomUUID()}`, [
        { id: 'p-1', title: 'Rate', text: 'up', grid: [0, 0, 6, 8], vis: { kind: 'line' } },
      ]);
      await page.goto(`/t/demo/board/${uid}`);
      await expect(page.getByRole('heading', { level: 3, name: 'Rate' })).toBeVisible();
      const firstLanguage = events.indexOf('language');
      const firstBoard = events.indexOf('board');
      expect(firstLanguage, events.join(' ')).toBeGreaterThanOrEqual(0);
      expect(firstBoard, events.join(' ')).toBeGreaterThanOrEqual(0);
      expect(firstLanguage, events.join(' ')).toBeLessThan(firstBoard);
    } finally {
      await deleteBoard(request, uid);
    }
  });
});

test.describe('e2e:lazy-load retry', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  // #752 review r2: a chunk import that failed (the editor's chunk itself, or a chunk it imports
  // statically) recovers with Retry once the network is back, on the production build. The HTML
  // spec lets an engine keep a failed module for its URL: this is the proof for Chromium; Firefox
  // and WebKit follow in #462.
  const CASES = [
    ['the editor chunk', /\/assets\/PanelEditor-[^/]+\.js$/],
    ['a static dependency of it', /\/assets\/PanelQueryField-[^/]+\.js$/],
  ] as const;
  for (const [what, chunk] of CASES) {
    test(`Retry recovers a failed import of ${what}`, async ({ page, request }, info) => {
      let aborted = 0;
      await page.route(chunk, async (r) => {
        aborted += 1;
        await r.abort('failed');
      });
      let uid: string | null = null;
      try {
        uid = await createBoard(request, `LR ${info.project.name} ${crypto.randomUUID()}`, [
          { id: 'p-1', title: 'Rate', text: 'up', grid: [0, 0, 6, 8], vis: { kind: 'line' } },
        ]);
        await page.goto(`/t/demo/board/${uid}`);
        await expect(page.getByRole('heading', { level: 3, name: 'Rate' })).toBeVisible();
        expect(aborted, 'the board loads neither chunk').toBe(0);
        await page.getByRole('button', { name: 'Panel menu: Rate' }).click();
        await page.getByRole('menuitem', { name: 'Edit panel' }).click();
        const dialog = page.getByRole('dialog', { name: 'Edit panel' });
        await expect(dialog.getByRole('alert')).toContainText("The editor couldn't be loaded");
        expect(aborted).toBeGreaterThan(0);
        await page.unroute(chunk);
        await dialog.getByRole('button', { name: 'Retry' }).click();
        await expect(
          page.getByRole('dialog', { name: 'Edit panel' }).getByRole('textbox', { name: 'Title' }),
        ).toBeVisible();
      } finally {
        await deleteBoard(request, uid);
      }
    });
  }

  // #752 review r4: opening an editor loads both editors' chunks, so the second try after a failure is
  // two retries at once. Each must settle: the panel editor opens, whoever asked for its stylesheet.
  test('after a failure and Close, opening the editor again loads it', async ({
    page,
    request,
  }, info) => {
    const chunks = /\/assets\/(?:PanelEditor|WidgetEditor)-[^/]+\.(?:js|css)$/;
    await page.route(chunks, (r) => r.abort('failed'));
    let uid: string | null = null;
    try {
      uid = await createBoard(request, `LO ${info.project.name} ${crypto.randomUUID()}`, [
        { id: 'p-1', title: 'Rate', text: 'up', grid: [0, 0, 6, 8], vis: { kind: 'line' } },
      ]);
      await page.goto(`/t/demo/board/${uid}`);
      await expect(page.getByRole('heading', { level: 3, name: 'Rate' })).toBeVisible();
      const open = async (): Promise<void> => {
        await page.getByRole('button', { name: 'Panel menu: Rate' }).click();
        await page.getByRole('menuitem', { name: 'Edit panel' }).click();
      };
      await open();
      const dialog = page.getByRole('dialog', { name: 'Edit panel' });
      await expect(dialog.getByRole('alert')).toContainText("The editor couldn't be loaded");
      await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
      await expect(dialog).toBeHidden();
      await page.unroute(chunks);
      await open();
      await expect(dialog.getByRole('textbox', { name: 'Title' })).toBeVisible();
    } finally {
      await deleteBoard(request, uid);
    }
  });

  // #752 review r3: the chunk's stylesheets failed too. Vite's preload helper never requests a failed
  // stylesheet twice, so Retry must request them again: the dialog opens styled, with one link per
  // stylesheet.
  const STYLED = [
    {
      what: 'the panel editor',
      abort: /\/assets\/PanelEditor-[^/]+\.(?:js|css)$/,
      sheets: ['PanelEditor'],
      open: 'Edit panel',
      dialog: 'Edit panel',
      failed: "The editor couldn't be loaded",
    },
    {
      what: 'the alert window',
      abort: /\/assets\/(?:PanelAlertDialogs|SeriesMatcher|condition)-[^/]+\.(?:js|css)$/,
      sheets: ['PanelAlertDialogs', 'SeriesMatcher', 'condition'],
      open: /^Add alert…/,
      dialog: 'New alert · Rate',
      failed: "Alert editing couldn't be loaded",
    },
  ] as const;
  for (const c of STYLED) {
    test(`Retry after the script and stylesheets of ${c.what} failed opens it styled`, async ({
      page,
      request,
    }, info) => {
      const aborted: string[] = [];
      await page.route(c.abort, async (r) => {
        aborted.push(new URL(r.request().url()).pathname);
        await r.abort('failed');
      });
      let uid: string | null = null;
      try {
        uid = await createBoard(request, `LS ${info.project.name} ${crypto.randomUUID()}`, [
          { id: 'p-1', title: 'Rate', text: 'up', grid: [0, 0, 6, 8], vis: { kind: 'line' } },
        ]);
        await page.goto(`/t/demo/board/${uid}`);
        await expect(page.getByRole('heading', { level: 3, name: 'Rate' })).toBeVisible();
        expect(aborted, 'the board loads none of them').toEqual([]);
        await page.getByRole('button', { name: 'Panel menu: Rate' }).click();
        await page.getByRole('menuitem', { name: c.open }).click();
        const shell = page.getByRole('dialog', {
          name: c.what === 'the panel editor' ? 'Edit panel' : 'Alert editing',
        });
        await expect(shell.getByRole('alert')).toContainText(c.failed);
        expect(
          aborted.some((a) => a.endsWith('.css')),
          aborted.join(' '),
        ).toBe(true);
        await page.unroute(c.abort);
        await shell.getByRole('button', { name: 'Retry' }).click();
        const dialog = page.getByRole('dialog', { name: c.dialog });
        await expect(dialog).toBeVisible();
        await expect(dialog).not.toHaveAttribute('aria-busy', 'true');
        for (const sheet of c.sheets) {
          const r = await page.evaluate(
            ({ sheet, name }) => {
              const links = [
                ...document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
              ].filter((l) => new URL(l.href).pathname.startsWith(`/assets/${sheet}-`));
              // A failed request leaves a sheet whose rules cannot be read: not loaded.
              const rulesOf = (l: HTMLLinkElement): CSSRule[] => {
                try {
                  return l.sheet === null ? [] : [...l.sheet.cssRules];
                } catch {
                  return [];
                }
              };
              const loaded = links.filter((l) => rulesOf(l).length > 0);
              const root = [...document.querySelectorAll('[role="dialog"]')].find(
                (d) =>
                  d.getAttribute('aria-labelledby') !== null &&
                  document
                    .getElementById(d.getAttribute('aria-labelledby') ?? '')
                    ?.textContent.includes(name),
              );
              // A rule of the stylesheet that matches an element of the dialog, applied: the
              // element's computed value is the rule's.
              const PROPS = [
                'display',
                'position',
                'flex-direction',
                'align-items',
                'justify-content',
                'overflow',
                'gap',
                'grid-template-columns',
              ];
              let applied = false;
              for (const l of loaded) {
                for (const rule of rulesOf(l)) {
                  if (!(rule instanceof CSSStyleRule) || root === undefined) continue;
                  for (const el of [root, ...root.querySelectorAll('*')]) {
                    if (!el.matches(rule.selectorText)) continue;
                    const cs = getComputedStyle(el);
                    if (
                      PROPS.some(
                        (p) =>
                          rule.style.getPropertyValue(p) !== '' &&
                          cs.getPropertyValue(p) === rule.style.getPropertyValue(p),
                      )
                    )
                      applied = true;
                  }
                }
              }
              return {
                links: links.length,
                loaded: loaded.length,
                applied,
                hasRoot: root !== undefined,
              };
            },
            { sheet, name: c.dialog },
          );
          expect(r, `${sheet}: one link, loaded`).toMatchObject({
            links: 1,
            loaded: 1,
            hasRoot: true,
          });
          if (sheet === c.sheets[0])
            expect(r.applied, `${sheet}: applied to the dialog`).toBe(true);
        }
      } finally {
        await deleteBoard(request, uid);
      }
    });
  }
});

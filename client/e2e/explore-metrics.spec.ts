/**
 * The Explore metrics page against the PulsusDB fake through the http-mode BFF (plan #63 Part C
 * Appendix C.4): completion, auto-vis, errors on run, the series table, cancellation, truncation and
 * refresh; and, on the stub build, that the editor chunk loads only with the page (`e2e:lazy-load`).
 * Each browser counts requests in its own windows, so parallel projects never match each other's
 * records, and no test resets the fake.
 */
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { covering, fakeRequests, runShift } from './fake.ts';
import { open, searchOf, timeTrigger, waitReady } from './helpers.ts';

const W0 = Date.UTC(2026, 0, 1);
const HOUR = 3_600_000;
const DAY = 86_400_000;
const MIN = 60_000;

function exploreUrl(q: string | null, fromMs = W0, toMs = W0 + HOUR, extra = ''): string {
  const iso = (ms: number) => encodeURIComponent(new Date(ms).toISOString());
  const qs = q === null ? '' : `&q=${encodeURIComponent(q)}`;
  return `/t/demo/query/promql?from=${iso(fromMs)}&to=${iso(toMs)}&refresh=off${qs}${extra}`;
}

const canvas = (page: Page) => page.locator('[data-chart-frame] canvas');
const editor = (page: Page) => page.getByRole('textbox', { name: 'PromQL query' });
const popup = (page: Page) => page.locator('.cm-tooltip-autocomplete');
const ready = (page: Page) => page.locator('[data-chart-frame][data-frame-ready="true"]');
const label = (page: Page) => canvas(page).getAttribute('aria-label');
const kind = (page: Page) => page.getByRole('button', { name: /^Kind of chart: / });
const statusLine = (page: Page) =>
  page.getByRole('status').filter({ hasText: /^(\d+ series|Scalar|String) · / });

/** The project's index among the three browsers: its own windows for counting requests. */
function idx(info: TestInfo): number {
  return Math.max(0, ['chromium', 'firefox', 'webkit'].indexOf(info.project.name));
}

test.describe('e2e:explore (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  test('e2e:explore-completion', async ({ page }) => {
    // A running clock: CodeMirror accepts an option only once `Date.now()` is 75 ms past the
    // popup's opening (`interactionDelay`), which a frozen clock never reaches. The window is
    // absolute, so the page does not depend on the time.
    await page.goto(exploreUrl(null));
    await waitReady(page, exploreUrl(null));
    await editor(page).click();
    await page.keyboard.type('http_requests_tot');
    const option = popup(page).getByRole('option').filter({ hasText: 'http_requests_total' });
    await expect(option).toBeVisible();
    await expect(option.locator('.cm-completionDetail')).toHaveText('counter');
    await page.waitForTimeout(150);
    await page.keyboard.press('Enter');
    await expect(editor(page)).toHaveText('http_requests_total');
  });

  test('e2e:metrics-autovis counter', async ({ page, request }) => {
    // e2e:explore-sends-inputs (plan #112, T06-029): the page sends the raw text and the rate
    // chip; the server plans the rewrite and sends it to PulsusDB.
    const sent = page.waitForRequest(
      (r) => r.method() === 'POST' && r.url().includes('/api/dash/v1/query/promql/range'),
    );
    await open(page, exploreUrl('http_requests_total'));
    const body = (await sent).postDataJSON() as { query?: unknown; rate?: unknown };
    expect(body.query).toBe('http_requests_total');
    expect(body.rate).toBe(true);
    await expect(ready(page)).toBeVisible();
    await expect
      .poll(
        async () =>
          (
            await fakeRequests(request, {
              path: '/api/v1/query_range',
              query: 'rate(http_requests_total[1m])',
              state: 'completed',
            })
          ).length,
      )
      .toBeGreaterThanOrEqual(1);
    const width = await page
      .locator('[data-chart-frame]')
      .locator('..')
      .evaluate((e) => e.clientWidth);
    // Beside the table of its series.
    expect(width).toBeGreaterThanOrEqual(600);
    expect(width).toBeLessThanOrEqual(3599);
    await expect.poll(() => label(page)).toMatch(/^Query result: line chart, 2 series/);
    // The rate that the server draws is a step like any other.
    const step = page.getByRole('button', { name: 'Take rate out' });
    await expect(page.getByText('Sent query: rate(http_requests_total[1m])')).toBeAttached();
    await step.click();
    await expect(step).toHaveCount(0);
    await expect.poll(() => searchOf(page)['rate']).toBe('off');
    await expect(page.getByText(/^Sent query:/)).toHaveCount(0);
    await expect.poll(() => label(page)).toMatch(/^Query result: line chart, 2 series/);
    await expect
      .poll(
        async () =>
          (
            await fakeRequests(request, {
              path: '/api/v1/query_range',
              query: 'http_requests_total',
              state: 'completed',
            })
          ).length,
      )
      .toBeGreaterThanOrEqual(1);
  });

  test('e2e:metrics-autovis histogram', async ({ page }) => {
    await open(page, exploreUrl('sum by (le) (rate(http_request_duration_seconds_bucket[5m]))'));
    await expect(ready(page)).toBeVisible();
    await expect.poll(() => label(page)).toMatch(/^Query result: heatmap,/);
    await expect(kind(page)).toHaveAccessibleName('Kind of chart: Auto (Heatmap)');
  });

  test('e2e:metrics-autovis scalar', async ({ page, request }) => {
    await open(page, exploreUrl('scalar(vector(1)) / 0'));
    await expect(ready(page)).toBeVisible();
    await expect.poll(() => label(page)).toMatch(/^Query result: stat/);
    await expect(kind(page)).toHaveAccessibleName('Kind of chart: Auto (Stat)');
    const rows = page.getByRole('table').getByRole('row');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(1).getByRole('cell').first()).toHaveText('scalar');
    const recs = await fakeRequests(request, {
      path: '/api/v1/query',
      query: 'scalar(vector(1)) / 0',
    });
    expect(recs.length).toBeGreaterThanOrEqual(1);
  });

  test('e2e:editor-error-on-run', async ({ page }) => {
    await open(page, exploreUrl('node_memory_free_bytes'));
    await expect(ready(page)).toBeVisible();
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+A');
    // Clear first: in Firefox, text inserted right after a click and select-all can land before the
    // selection CodeMirror has not read yet.
    await page.keyboard.press('Backspace');
    await page.keyboard.insertText('rate(http_server_duration_bucket{service="checkout"[5m])');
    await page.keyboard.press('Enter');
    await expect(page.locator('.cm-lintRange-error')).toHaveText('[');
    await expect(page.getByRole('alert')).toContainText(
      'parse error: unexpected "[" in label matching, expected string',
    );
    expect(await label(page)).toContain('3 series');
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+A');
    // Clear first: in Firefox, text inserted right after a click and select-all can land before the
    // selection CodeMirror has not read yet.
    await page.keyboard.press('Backspace');
    await page.keyboard.insertText('sum(up');
    await page.keyboard.press('Enter');
    await expect(page.locator('.cm-lintRange-error')).toHaveText('sum(up');
    await expect(page.getByRole('alert')).toHaveText(/\(position unknown\)$/);
  });

  test('e2e:series-table', async ({ page }) => {
    await open(page, exploreUrl('node_memory_free_bytes'));
    await expect(ready(page)).toBeVisible();
    const table = page.getByRole('table');
    await table.getByRole('button', { name: 'Highest' }).click();
    const first = table
      .getByRole('row')
      .nth(1)
      .getByRole('button', { name: /^node_memory_free_bytes/ });
    // What tells it from the others shows; its name is whole.
    await expect(first).toHaveAccessibleName('node_memory_free_bytes{instance="a:9100"}');
    await expect(first).toHaveText('a:9100');
    await first.click();
    await expect.poll(() => label(page)).toContain('1 series');
    await expect(first).toHaveAttribute('aria-pressed', 'true');
    await first.click();
    await expect.poll(() => label(page)).toContain('3 series');
    await expect(first).toHaveAttribute('aria-pressed', 'false');
  });

  test('e2e:explore-cancel', async ({ page, request }, info) => {
    // A day apart (#304): adjacent windows share the range store's buckets (and a step keeps what
    // the next window still needs), so each step is a URL change, 100 ms apart.
    const A = Date.UTC(2026, 0, 2 + idx(info)) + runShift(info);
    const B = A + DAY;
    const C = B + DAY;
    await open(page, exploreUrl('slow_metric', A, A + HOUR));
    await expect(statusLine(page)).toHaveText(/^0 series · step 15 s/, { timeout: 5_000 });
    const t0 = Date.now();
    const at = async (start: number) =>
      (await covering(request, start, start + HOUR, { query: 'slow_metric' }))
        .filter((r) => r.receivedAtMs >= t0)
        .map((r) => r.state);
    const go = (u: string) =>
      page.evaluate((url) => {
        history.pushState(null, '', url);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }, u);
    await go(exploreUrl('slow_metric', B, B + HOUR));
    await expect.poll(() => at(B), { intervals: [10], timeout: 150 }).toHaveLength(1);
    await go(exploreUrl('slow_metric', C, C + HOUR));
    expect(Date.now() - t0).toBeLessThanOrEqual(400);
    await expect
      .poll(async () => ({ b: await at(B), c: await at(C) }), { timeout: 6_000 })
      .toEqual({ b: ['cancelled'], c: ['completed'] });
    await expect(timeTrigger(page)).toContainText(new Date(C).toISOString().slice(11, 16));
    await expect(statusLine(page)).toHaveText(/^0 series/);
  });

  test('e2e:explore-truncation', async ({ page, request }, info) => {
    const T = Date.UTC(2026, 2, 1 + idx(info));
    // Per step (#543): the truncated transcript answers the text as written.
    // As a heatmap, which isn't cut to its highest series (T07-043): of any other the source would choose them.
    await open(page, exploreUrl('topk(1000, up)', T, T + HOUR, '&rank=step&vis=heatmap'));
    const box = page.getByRole('status', { name: 'Query notices' });
    await expect(box).toContainText('Partial data');
    await expect(box).toContainText('results truncated due to limit');
    await box.getByRole('button', { name: 'Narrow the time range' }).click();
    await expect.poll(() => searchOf(page)['from']).toBe(new Date(T + 15 * MIN).toISOString());
    expect(searchOf(page)['to']).toBe(new Date(T + 45 * MIN).toISOString());
    await expect
      .poll(
        async () =>
          (
            await covering(request, T + 15 * MIN, T + 45 * MIN, {
              query: 'topk(1000, up)',
              state: 'completed',
            })
          ).length,
      )
      .toBeGreaterThanOrEqual(1);

    await open(page, exploreUrl('{__name__=~".+"}', T, T + HOUR));
    const alert = page.getByRole('alert');
    await alert.getByRole('button', { name: 'Narrow the time range' }).click();
    await expect
      .poll(
        async () =>
          (await covering(request, T + 15 * MIN, T + 45 * MIN, { query: '{__name__=~".+"}' }))
            .length,
      )
      .toBeGreaterThanOrEqual(1);
  });

  test('e2e:explore-refresh', async ({ page, request }, info) => {
    const R = Date.UTC(2026, 1, 1 + idx(info)) + runShift(info);
    await open(page, exploreUrl('empty_metric', R, R + HOUR));
    await expect(statusLine(page)).toHaveText(/^0 series/);
    await page.getByRole('button', { name: 'Refresh now' }).click();
    await expect
      .poll(
        async () =>
          // At the view's step: the zoom-out ladder (#304 Part B) covers it too, coarser.
          (
            await covering(request, R, R + HOUR, {
              query: 'empty_metric',
              state: 'completed',
              step: '15',
            })
          ).length,
      )
      .toBe(2);
  });
});

test.describe('e2e:lazy-load explore', () => {
  test('the editor chunk loads with Explore only, once', async ({ page }) => {
    const editorUrls: string[] = [];
    page.on('request', (r) => {
      if (/\/assets\/editor-[^/]+\.js$/.test(new URL(r.url()).pathname)) editorUrls.push(r.url());
    });
    await open(page, '/t/demo/boards');
    await waitReady(page, '/t/demo/boards');
    expect(editorUrls).toEqual([]);
    await page
      .getByRole('navigation', { name: 'Main' })
      .getByRole('link', { name: 'PromQL metrics', exact: true })
      .click();
    await expect(editor(page)).toBeVisible();
    expect(editorUrls.length).toBeGreaterThanOrEqual(1);
    expect(new Set(editorUrls).size).toBe(editorUrls.length);
  });

  test('a board loads the editor chunk for its PromQL panels, once', async ({ page }) => {
    // Board panels read the query shape through the language module (plan #64 R4).
    const editorUrls: string[] = [];
    page.on('request', (r) => {
      if (/\/assets\/editor-[^/]+\.js$/.test(new URL(r.url()).pathname)) editorUrls.push(r.url());
    });
    await open(page, '/t/demo/boards');
    expect(editorUrls).toEqual([]);
    await open(page, '/t/demo/board/b-1');
    // Request rate and Error ratio: Request latency, below the fold, does not query (T07-012).
    await expect(page.locator('[data-chart-frame][data-frame-ready="true"]')).toHaveCount(2);
    expect(editorUrls.length).toBeGreaterThanOrEqual(1);
    expect(new Set(editorUrls).size).toBe(editorUrls.length);
  });
});

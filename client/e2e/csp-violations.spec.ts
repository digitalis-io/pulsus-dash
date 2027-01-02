import { expect, test, type Page, type Worker } from '@playwright/test';
import { productionHeaders } from '../config/headers.ts';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { fakeRequests } from './fake.ts';
import {
  ALL_PAGES,
  EXPLORE_RESULT,
  GALLERY_URL,
  LOGS_RESULT,
  open,
  openPicker,
  openUserMenu,
  SHELL_PAGES,
} from './helpers.ts';
import { leg, TIERS } from './engine.ts';
import { addFunction } from './promLists.ts';

declare global {
  interface Window {
    __cspViolations: string[];
    __longTasks: { start: number; duration: number }[];
  }
}

test.describe('e2e:csp-violations', () => {
  test('no CSP or Trusted Types violation on any page or overlay', async ({ page }) => {
    // Every page and overlay, then Explore with the editor, its popup and the picker.
    test.setTimeout(60_000);
    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        window.__cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`);
      });
    });
    const console: string[] = [];
    page.on('console', (m) => {
      if (/Content[- ]Security[- ]Policy|Trusted Type/i.test(m.text())) console.push(m.text());
    });

    for (const url of ALL_PAGES) {
      await open(page, url);
      if ((SHELL_PAGES as readonly string[]).includes(url)) {
        const dialog = await openPicker(page);
        await dialog.getByRole('grid').waitFor();
        await page.keyboard.press('Escape');
        const menu = await openUserMenu(page);
        await menu.getByRole('menuitem', { name: 'About Pulsus Dash' }).click();
        await page
          .getByRole('dialog', { name: 'About Pulsus Dash' })
          .getByRole('button', { name: 'Close' })
          .click();
      }
      expect(await page.evaluate(() => window.__cspViolations), url).toEqual([]);
    }

    // The PromQL page: the editor, its completion popup, a hint, a press on a list and the sidebar made wider.
    await open(page, EXPLORE_RESULT);
    await expect(page.getByRole('table').getByRole('row')).toHaveCount(4);
    await page.getByRole('textbox', { name: 'PromQL query' }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Control+Space');
    await page.locator('.cm-tooltip-autocomplete').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('[data-tray="metric"] [data-type]').first().hover();
    await page.getByRole('tooltip').waitFor();
    await page.getByRole('separator', { name: 'Sidebar width' }).focus();
    await page.keyboard.press('ArrowRight');
    await addFunction(page, /^max, /);
    await expect.poll(() => page.url()).toContain('max');
    expect(await page.evaluate(() => window.__cspViolations), EXPLORE_RESULT).toEqual([]);

    // Explore › Logs with a result: the LogQL editor's completion popup and Wrap lines (plan #66
    // Part C).
    await open(page, LOGS_RESULT);
    await expect(
      page.getByRole('list', { name: 'Log lines' }).locator('[data-log-row]'),
    ).not.toHaveCount(0);
    await page.getByRole('textbox', { name: 'LogQL query' }).click();
    // Inside the selector, after `{`: the label names.
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Control+Space');
    await page.locator('.cm-tooltip-autocomplete').waitFor();
    await page.keyboard.press('Escape');
    // The checkbox's input is visually hidden: press its label.
    const wrapLabel = page.getByText('Wrap lines', { exact: true });
    await wrapLabel.click();
    await expect(page.getByRole('checkbox', { name: 'Wrap lines' })).toBeChecked();
    await wrapLabel.click();
    await expect(page.getByRole('checkbox', { name: 'Wrap lines' })).not.toBeChecked();
    expect(await page.evaluate(() => window.__cspViolations), LOGS_RESULT).toEqual([]);

    // A board LogQL stream panel and its Wrap lines (plan #67).
    await open(page, '/t/demo/board/b-1');
    const errors = page.locator('[data-panel]', {
      has: page.getByRole('heading', { level: 3, name: 'Errors', exact: true }),
    });
    await errors.scrollIntoViewIfNeeded();
    await expect(
      page.getByRole('list', { name: 'Log lines: Errors' }).locator('[data-log-row]'),
    ).not.toHaveCount(0);
    const panelWrap = errors.getByText('Wrap lines', { exact: true });
    await panelWrap.click();
    await expect(errors.getByRole('checkbox', { name: 'Wrap lines' })).toBeChecked();
    expect(await page.evaluate(() => window.__cspViolations), 'board log panel').toEqual([]);

    // The board panel editor with the PromQL editor, its popup and the picker (plan #64 A.3).
    await open(page, '/t/demo/board/b-1');
    await page.getByRole('button', { name: 'Panel menu: Request rate' }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    const d = page.getByRole('dialog', { name: 'Edit panel' });
    await d.getByRole('textbox', { name: 'Query' }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Control+Space');
    await page.locator('.cm-tooltip-autocomplete').waitFor();
    await page.keyboard.press('Escape');
    await d.getByRole('combobox', { name: 'Metric' }).focus();
    await page.getByRole('listbox').waitFor();
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => window.__cspViolations), 'board panel editor').toEqual([]);
    expect(console).toEqual([]);
    expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);

    // A navigation's Accept: the BFF serves index.html only to requests that accept HTML.
    const response = await page.request.get('/t/demo/boards', { headers: { Accept: 'text/html' } });
    const headers = response.headers();
    for (const [k, v] of Object.entries(productionHeaders))
      expect(headers[k.toLowerCase()], k).toBe(v);
  });
});

/**
 * The engine under the production policy (plan #68 C1 §5, ADR-0026, T03-022): isolated, the
 * engine's workers and wasm admitted, the recovery's CSSOM style allowed. Runs in the engine
 * projects only (playwright.engine.config.ts: the fault build), each on its tier.
 */
test.describe('e2e:csp-violations (engine)', () => {
  test('the engine draws and recovers with no CSP or Trusted Types violation', async ({
    page,
  }, info) => {
    const tier = TIERS[info.project.name];
    test.skip(tier === undefined, 'engine projects only');
    if (tier === undefined) return;
    test.setTimeout(90_000);
    await leg(info, async () => {
      await page.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener('securitypolicyviolation', (e) => {
          window.__cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`);
        });
      });
      const console: string[] = [];
      page.on('console', (m) => {
        if (/Content[- ]Security[- ]Policy|Trusted Type/i.test(m.text())) console.push(m.text());
      });
      const lineCanvases = page.locator('[data-gallery-id^="line-"] canvas:not([data-retired])');

      await open(page, `${GALLERY_URL}${tier.query}`);
      await expect(page.locator('html')).toHaveAttribute('data-dash-status', tier.status);
      await expect(page.locator('[data-chart-frame][data-frame-ready="true"]')).not.toHaveCount(0);
      for (const c of await lineCanvases.all())
        await expect(c).toHaveAttribute('data-engine', tier.engine);
      expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
      expect(await page.evaluate(() => window.__cspViolations), 'gallery').toEqual([]);

      await open(page, `/t/demo/board/b-1?${tier.query.slice(1)}`);
      await expect(page.locator('html')).toHaveAttribute('data-dash-status', tier.status);
      await expect(
        page.locator(`[data-chart-frame] canvas[data-engine="${tier.engine}"]`).first(),
      ).toBeVisible();
      expect(await page.evaluate(() => window.__cspViolations), 'board').toEqual([]);

      await open(page, `${GALLERY_URL}${tier.query}&fault=surface`);
      const recovered = page.locator('[data-gallery-id="line-1"] [data-chart-frame]');
      // The fault comes with the first frame, which takes a software renderer a while.
      await expect(recovered.locator('[data-engine-notice]')).toBeVisible({ timeout: 20_000 });
      const retired = recovered.locator('canvas[data-retired]');
      await expect(retired).toHaveCount(1);
      expect(await retired.evaluate((c) => getComputedStyle(c).display)).toBe('none');
      expect(await page.evaluate(() => window.__cspViolations), 'recovery').toEqual([]);
      expect(console).toEqual([]);
    });
  });

  /**
   * Plan #68 C2d2 (ADR-0033): the single-thread engine under the same policy. Its ST render
   * worker is admitted; the page then cannot start any other worker script: a string URL is
   * refused by the Trusted Types sink and a second `pulsus-engine` policy cannot be made.
   */
  test('the ST engine boots with no CSP or Trusted Types violation; no other worker starts', async ({
    page,
  }, info) => {
    test.skip(info.project.name !== 'lavapipe', 'lavapipe only');
    test.setTimeout(90_000);
    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        window.__cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`);
      });
    });
    const workers: string[] = [];
    page.on('worker', (w) => workers.push(w.url()));
    await open(page, `${GALLERY_URL}&engine=wasm&mode=st`);
    const html = page.locator('html');
    await expect(html).toHaveAttribute('data-dash-status', '2');
    await expect(html).toHaveAttribute('data-dash-mode', 'st');
    for (const c of await page
      .locator('[data-gallery-id^="line-"] canvas:not([data-retired])')
      .all())
      await expect(c).toHaveAttribute('data-engine', 'wasm-webgl2');
    expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
    expect(await page.evaluate(() => window.__cspViolations), 'ST gallery').toEqual([]);
    expect(workers.filter((u) => /render-st\.worker/.test(u))).toHaveLength(1);
    const before = workers.length;
    const r = await page.evaluate(() => {
      const out: string[] = [];
      try {
        new Worker('/assets/other.js', { type: 'module' });
        out.push('string: started');
      } catch (e) {
        out.push(`string: ${(e as Error).name}`);
      }
      try {
        const tt = (
          globalThis as unknown as {
            trustedTypes: { createPolicy(n: string, r: unknown): unknown };
          }
        ).trustedTypes;
        tt.createPolicy('pulsus-engine', { createScriptURL: (u: string) => u });
        out.push('policy: made');
      } catch (e) {
        out.push(`policy: ${(e as Error).name}`);
      }
      return out;
    });
    expect(r).toEqual(['string: TypeError', 'policy: TypeError']);
    await page.waitForTimeout(500);
    expect(workers.length).toBe(before);
  });

  /**
   * Plan #68 C2d2 (ADR-0033, review r1): the page's own `pulsus-engine` policy, under the
   * production CSP, admits the ST render worker's URL and refuses an unrelated same-origin script,
   * the same worker URL with a query, and a `blob:` URL, with a `TypeError` and no worker. Through
   * the fault build's probe (`__dashProbe.policyWorker`), which calls `workers.ts` `scriptUrl`.
   */
  test('the pulsus-engine policy refuses an unrelated same-origin URL; no worker starts', async ({
    page,
  }, info) => {
    test.skip(info.project.name !== 'lavapipe', 'lavapipe only');
    test.setTimeout(90_000);
    const workers: string[] = [];
    page.on('worker', (w) => workers.push(w.url()));
    await open(page, `${GALLERY_URL}&engine=wasm&mode=st&probe=1`);
    await expect(page.locator('html')).toHaveAttribute('data-dash-mode', 'st');
    await expect(page.locator('html')).toHaveAttribute('data-dash-status', '2');
    const st = workers.find((u) => /render-st\.worker/.test(u));
    expect(st, 'the ST render worker').toBeDefined();
    const path = new URL(st ?? '').pathname;
    const before = workers.length;
    const r = await page.evaluate(
      (urls) => {
        const p = (window as unknown as { __dashProbe: { policyWorker(u: string): string } })
          .__dashProbe;
        return urls.map((u) => p.policyWorker(u));
      },
      ['/assets/other.js', `${path}?x=1`, 'blob:x', path],
    );
    // The control: the engine's own worker script is admitted (and its worker ended at once).
    expect(r).toEqual(['TypeError', 'TypeError', 'TypeError', 'started']);
    await page.waitForTimeout(500);
    const started = workers.slice(before);
    expect(started.every((u) => new URL(u).pathname === path)).toBe(true);
    expect(started.length).toBeLessThanOrEqual(1);
  });
});

/**
 * The application-worker leg (ADR-0042, T03-026, T18-005): under `productionHeaders` (the CSP names
 * `pulsus-app-workers`) the table and histogram workers start through the application worker
 * policy with no CSP or Trusted Types violation (W1, W3), and a page script can neither take the
 * policy's name nor start a worker from a string, a listed URL with a query or a `blob:` URL (W2).
 * Against the PulsusDB fake through the http-mode BFF.
 */
test.describe('e2e:csp-violations (application workers)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  /** The fake's generated instant answer: series i is valued 1 + i + the wave. */
  const ROWS = 10_000;
  const TABLE_WORKER = /\/assets\/app-table\.worker-[^/]+\.js$/;
  const HIST_WORKER = /\/assets\/app-histogram\.worker-[^/]+\.js$/;
  const FROM = '2026-01-01T00:00:00.000Z';
  const TO = '2026-01-01T01:00:00.000Z';
  const boardUrl = (uid: string): string =>
    `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  /** Violations, Trusted Types console messages, long tasks and started workers, from the start. */
  async function watch(page: Page): Promise<{ console: string[]; workers: Worker[] }> {
    await page.addInitScript(() => {
      window.__cspViolations = [];
      window.__longTasks = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        window.__cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`);
      });
      new PerformanceObserver((list) => {
        for (const e of list.getEntries())
          window.__longTasks.push({ start: e.startTime, duration: e.duration });
      }).observe({ type: 'longtask', buffered: true });
    });
    const console: string[] = [];
    page.on('console', (m) => {
      if (/Content[- ]Security[- ]Policy|Trusted Type/i.test(m.text())) console.push(m.text());
    });
    const workers: Worker[] = [];
    page.on('worker', (w) => workers.push(w));
    return { console, workers };
  }

  /** A board with one 10 000-row instant table, opened; its grid and the table worker. */
  async function tableBoard(
    page: Page,
    request: Parameters<typeof createBoard>[0],
    title: string,
    workers: Worker[],
  ): Promise<{ grid: ReturnType<Page['getByRole']>; worker: Worker }> {
    uid = await createBoard(request, title, [
      {
        id: 'p-1',
        title: 'Rows',
        text: 'app_worker_rows',
        grid: [0, 0, 12, 12],
        vis: { kind: 'table', options: { queryType: 'instant' } },
      },
    ]);
    const response = await page.goto(boardUrl(uid));
    expect(response?.headers()['content-security-policy']).toBe(
      productionHeaders['Content-Security-Policy'],
    );
    const grid = page.getByRole('grid', { name: 'Rows' });
    await expect(grid).toHaveAttribute('aria-rowcount', String(ROWS + 1), { timeout: 30_000 });
    await expect.poll(() => workers.filter((w) => TABLE_WORKER.test(w.url())).length).toBe(1);
    const worker = workers.find((w) => TABLE_WORKER.test(w.url()));
    if (worker === undefined) throw new Error('no table worker');
    return { grid, worker };
  }

  const firstRow = (grid: ReturnType<Page['getByRole']>) =>
    grid
      .locator('[role="row"][data-index="0"] [role="gridcell"]')
      .evaluateAll((cs) => cs.map((c) => c.textContent.trim()));

  test('W1: a 10 000-row board table sorts in its worker with no violation', async ({
    page,
    request,
  }, info) => {
    test.setTimeout(120_000);
    const { console, workers } = await watch(page);
    const { grid, worker } = await tableBoard(
      page,
      request,
      `W1 ${info.project.name} ${crypto.randomUUID()}`,
      workers,
    );
    expect(workers).toHaveLength(1);
    // Count the worker's `view` requests from here on.
    await worker.evaluate(() => {
      const g = self as unknown as { __views: number };
      g.__views = 0;
      self.addEventListener('message', (e: MessageEvent<{ type?: string }>) => {
        if (e.data.type === 'view') g.__views += 1;
      });
    });
    const sort = grid.getByRole('button', { name: 'Sort by Value' });
    // In the page: the click, then each frame until the column is sorted and the first row is the
    // fixture's minimum (series 0).
    const span = await sort.evaluate(async (button) => {
      const t0 = performance.now();
      (button as HTMLButtonElement).click();
      const grid = button.closest('[role="grid"]');
      const header = button.closest('[role="columnheader"]');
      const first = (): string =>
        grid?.querySelector('[role="row"][data-index="0"] [role="gridcell"]')?.textContent ?? '';
      while (
        (header?.getAttribute('aria-sort') !== 'ascending' || first().trim() !== '0') &&
        performance.now() - t0 < 10_000
      ) {
        await new Promise((r) => {
          requestAnimationFrame(() => {
            r(null);
          });
        });
      }
      return { t0, t1: performance.now() };
    });
    expect(span.t1 - span.t0).toBeLessThan(10_000);
    expect((await firstRow(grid))[0]).toBe('0');
    await expect
      .poll(() => worker.evaluate(() => (self as unknown as { __views: number }).__views))
      .toBeGreaterThanOrEqual(1);
    const long = await page.evaluate(
      ({ t0, t1 }) =>
        window.__longTasks.filter(
          (t) => t.duration > 50 && t.start + t.duration > t0 && t.start < t1,
        ),
      span,
    );
    expect(long, 'main-thread long tasks from the click to the sorted first row').toEqual([]);
    expect(workers).toHaveLength(1);
    expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
    expect(console).toEqual([]);
  });

  test('W2: a page script cannot take the policy or start a worker from another URL', async ({
    page,
    request,
  }, info) => {
    test.setTimeout(120_000);
    const { workers } = await watch(page);
    const { worker } = await tableBoard(
      page,
      request,
      `W2 ${info.project.name} ${crypto.randomUUID()}`,
      workers,
    );
    const path = new URL(worker.url()).pathname;
    const before = workers.length;
    const r = await page.evaluate((url) => {
      const out: string[] = [];
      const tt = (
        globalThis as unknown as {
          trustedTypes: { createPolicy(n: string, r: unknown): unknown };
        }
      ).trustedTypes;
      try {
        tt.createPolicy('pulsus-app-workers', { createScriptURL: (u: string) => u });
        out.push('policy: made');
      } catch (e) {
        out.push(`policy: ${(e as Error).name}`);
      }
      const blob = URL.createObjectURL(new Blob(['postMessage(1)'], { type: 'text/javascript' }));
      for (const [what, u] of [
        ['string', url],
        ['query', `${url}?x`],
        ['blob', blob],
      ] as const) {
        try {
          new Worker(u, { type: 'module' });
          out.push(`${what}: started`);
        } catch (e) {
          out.push(`${what}: ${(e as Error).name}`);
        }
      }
      return out;
    }, path);
    expect(r).toEqual([
      'policy: TypeError',
      'string: TypeError',
      'query: TypeError',
      'blob: TypeError',
    ]);
    await page.waitForTimeout(500);
    expect(workers.length).toBe(before);
  });

  test('W3: a histogram of about 10^6 samples starts its worker with no violation', async ({
    page,
    request,
  }, info) => {
    test.setTimeout(120_000);
    const { console, workers } = await watch(page);
    const run = crypto.randomUUID();
    uid = await createBoard(request, `W3 ${info.project.name} ${run}`, [
      {
        id: 'p-1',
        title: 'Samples',
        text: `app_worker_samples{run="${run}"}`,
        grid: [0, 0, 12, 10],
        vis: { kind: 'histogram' },
      },
    ]);
    await page.goto(boardUrl(uid));
    const hist = page
      .locator('[data-panel]')
      .filter({ has: page.getByRole('heading', { level: 3, name: 'Samples', exact: true }) });
    await expect(hist.locator('[data-hist-result="frame"]')).toHaveCount(1, { timeout: 60_000 });
    expect(workers.filter((w) => HIST_WORKER.test(w.url()))).toHaveLength(1);
    // The samples the histogram binned: the fake's 4 200 series × the points of each grid.
    const reqs = (await fakeRequests(request, { transcript: 'app-worker-samples' })).filter((x) =>
      x.query.includes(run),
    );
    const samples = reqs.reduce(
      (n, x) => n + 4200 * (Math.floor((Number(x.end) - Number(x.start)) / Number(x.step)) + 1),
      0,
    );
    info.annotations.push({ type: 'samples', description: String(samples) });
    expect(samples).toBeGreaterThanOrEqual(900_000);
    expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
    expect(console).toEqual([]);
  });
});

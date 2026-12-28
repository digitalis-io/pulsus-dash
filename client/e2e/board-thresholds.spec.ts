/**
 * Board legends, thresholds and stat tiles against the PulsusDB fake through the http-mode BFF
 * (plan #64 Part B Appendix B.3, E7–E9): the legend table with its threshold states, isolation, the
 * compact legend of a 4-row panel by keyboard, Legend Hidden and a threshold edit through save and
 * reload, an unparsable value that blocks the save, and the stat tile's chip, threshold text and
 * sparkline; graph mode none (#297), an instant stat (#292), and a stat scrolled out of view and back (#296). The window is
 * the one the `gauge-range` transcript's samples are on.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard, type PanelInput } from './boardApi.ts';
import { colour } from '../src/styles/tokens.ts';

type SeriesKey = `series-${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8}`;

/** `rgb(r, g, b)` of a `#RRGGBB` token, as computed styles print it. */
function rgb(hex: string): string {
  const b = (i: number): number => parseInt(hex.slice(i, i + 2), 16);
  return `rgb(${String(b(1))}, ${String(b(3))}, ${String(b(5))})`;
}

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';
const GAUGE = 'node_memory_free_bytes';
/** One series of `GAUGE` (#174): a stat of several series is a grid; these tests are one tile's. */
const GAUGE_ONE = 'node_memory_free_bytes{instance="a:9100"}';

const boardUrl = (uid: string): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

const LINE_VIS = {
  kind: 'line',
  thresholds: {
    direction: 'above',
    steps: [
      { value: 1.5e9, state: 'watch', label: '' },
      { value: 2.5e9, state: 'degraded', label: 'High' },
    ],
  },
};

const E7_PANELS: PanelInput[] = [
  { id: 'p-1', title: 'Memory', text: GAUGE, grid: [0, 0, 8, 10], vis: LINE_VIS },
  { id: 'p-2', title: 'Short', text: GAUGE, grid: [8, 0, 4, 4], vis: LINE_VIS },
];

/** B.4 matrix L: per row a, b, c, the `data-state` of Mean, Max and Last ('' = none). */
const MATRIX = [
  ['watch', 'degraded', ''],
  ['watch', 'watch', 'watch'],
  ['', '', ''],
];

async function states(table: Locator): Promise<string[][]> {
  return table.locator('tbody tr').evaluateAll((rows) =>
    rows.map((r) =>
      // After the Select toggle (T25-016) and the series name.
      [...r.querySelectorAll('td')].slice(2).map((c) => c.getAttribute('data-state') ?? ''),
    ),
  );
}

async function headers(table: Locator): Promise<string[]> {
  return (await table.locator('thead th').allTextContents()).map((s) => s.trim());
}

/** The panel's chart summary label (the canvas's accessible name). */
const chartLabel = (p: Locator): Locator => p.locator('[data-chart-frame] canvas[role="img"]');

/** Parts of a stat canvas: the tile's left edge, where only the sparkline runs, and the value's. */
type Band = 'spark' | 'value';

/**
 * Ink in a band of the panel's visible canvas: pixels that differ from the one 4 CSS px above by
 * over 40 in some RGB channel, so a line or a glyph counts and the tile's smooth wash does not.
 * `spark`: the tile's 12 px margin on the left, under the 72 px head (only the sparkline runs into
 * the margin); `value`: the middle half, in the upper 70 % of the tile.
 */
async function bandInk(page: Page, title: string, band: Band): Promise<number> {
  const canvas = panel(page, title).locator('[data-chart-frame] canvas').first();
  return canvas.evaluate((c: HTMLCanvasElement, b: Band) => {
    const ctx = c.getContext('2d');
    if (ctx === null) return -1;
    const dpr = c.width / c.clientWidth;
    const [w, h] = [c.clientWidth, c.clientHeight];
    const x0 = Math.round((b === 'spark' ? 0 : 0.25 * w) * dpr);
    const y0 = Math.round((b === 'spark' ? 72 : 8) * dpr);
    const bw = Math.round((b === 'spark' ? 12 : 0.5 * w) * dpr);
    const bh = Math.round((b === 'spark' ? h - 72 : 0.7 * h - 8) * dpr);
    if (bw <= 0 || bh <= 0) return 0;
    const d = ctx.getImageData(x0, y0, bw, bh).data;
    const up = Math.round(4 * dpr) * bw * 4;
    let n = 0;
    for (let i = up; i < d.length; i += 4) {
      const diff = Math.max(
        ...[0, 1, 2].map((k) => Math.abs((d[i + k] ?? 0) - (d[i + k - up] ?? 0))),
      );
      if (diff > 40) n += 1;
    }
    return n;
  }, band);
}

const sparkInk = (page: Page, title: string): Promise<number> => bandInk(page, title, 'spark');

test.describe('e2e:board-thresholds (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('e2e:board-thresholds-legend', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `E7 ${info.project.name} ${crypto.randomUUID()}`, E7_PANELS);
    // The current board spec version (BoardSchemaVersion): the server stamps it on every write.
    const fresh = await request.get(`${BOARDS_API}/${uid}`);
    const { schema_version: current } = (await fresh.json()) as { schema_version: number };
    await page.goto(boardUrl(uid));
    const memory = panel(page, 'Memory');
    const short = panel(page, 'Short');
    await expect(memory.locator('[data-frame-ready="true"]')).toHaveCount(1);
    await expect(short.locator('[data-frame-ready="true"]')).toHaveCount(1);

    // The table legend of the tall panel: mean, max and last with the threshold states.
    const legend = memory.locator('[data-panel-legend="table"]');
    const table = legend.getByRole('table');
    await expect(table.locator('tbody tr')).toHaveCount(3);
    expect(await headers(table)).toEqual(['Select', 'Series', 'Mean', 'Max', 'Last']);
    expect(await states(table)).toEqual(MATRIX);
    await expect(table.locator('td[data-state="degraded"]').first()).toHaveText(/^◉/);

    // The 4-row panel: a compact legend, reached by keyboard from its header.
    const compact = short.locator('[data-panel-legend="compact"]');
    await expect(compact.locator('[data-legend-item]')).toHaveCount(3);
    // e2e:legend-chips (#282 Part 2a §4.5): each item is a 24 px chip tinted with its series colour.
    const items = compact.locator('[data-legend-item]');
    for (let i = 0; i < 3; i++) {
      const item = items.nth(i);
      const n = await item.getAttribute('data-series');
      expect(n, `item ${String(i)} data-series`).not.toBeNull();
      const chip = await item.evaluate((e) => {
        const s = getComputedStyle(e);
        const b = getComputedStyle(e, '::before');
        return {
          height: e.getBoundingClientRect().height,
          radius: s.borderTopLeftRadius,
          tint: b.backgroundColor,
          opacity: b.opacity,
        };
      });
      expect(chip.height, `item ${String(i)} height`).toBeGreaterThanOrEqual(24);
      expect(chip.radius, `item ${String(i)} radius`).toBe('4px');
      expect(chip.tint, `item ${String(i)} tint`).toBe(
        rgb(colour.dark[`series-${n ?? ''}` as SeriesKey]),
      );
      expect(chip.opacity, `item ${String(i)} opacity`).toBe('0.12');
    }
    await short.getByRole('button', { name: 'Panel menu: Short' }).focus();
    // Until focus is on a legend item: Firefox also stops on the scrolling list itself.
    for (let i = 0; i < 60; i++) {
      const onItem = await compact.evaluate(
        (el) =>
          el.contains(document.activeElement) &&
          document.activeElement?.matches('[data-legend-item]') === true,
      );
      if (onItem) break;
      await page.keyboard.press('Tab');
    }
    const first = compact.locator('[data-legend-item]').first();
    await expect(first).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(first).toHaveAttribute('aria-pressed', 'true');
    await expect(chartLabel(short)).toHaveAttribute('aria-label', /, 1 series,/);
    const button = compact.getByRole('button', { name: 'Legend table' });
    for (let i = 0; i < 10; i++) {
      if (await button.evaluate((el) => el === document.activeElement)) break;
      await page.keyboard.press('Tab');
    }
    await expect(button).toBeFocused();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: /^Legend\. / });
    const popoverTable = dialog.getByRole('table');
    expect(await headers(popoverTable)).toEqual(['Select', 'Series', 'Mean', 'Max', 'Last']);
    expect(await states(popoverTable)).toEqual(MATRIX);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(button).toBeFocused();

    // A row isolates its series locally; a second choice shows all again.
    // Exact: the row's Select toggle (T25-016) is named "Select <series>".
    const row = legend.getByRole('button', { name: `${GAUGE}{instance="a:9100"}`, exact: true });
    await row.click();
    await expect(row).toHaveAttribute('aria-pressed', 'true');
    await expect(chartLabel(memory)).toHaveAttribute('aria-label', /, 1 series,/);
    await row.click();
    await expect(chartLabel(memory)).toHaveAttribute('aria-label', /, 3 series,/);

    // Legend Hidden and a threshold edit survive save and reload.
    await page.getByRole('button', { name: 'Edit board' }).click();
    // The Edit grid is a lazy chunk; its panels replace the View grid's once it has loaded.
    await expect(page.locator('.react-grid-item')).toHaveCount(2);
    await page.getByRole('button', { name: 'Panel menu: Memory' }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit panel' });
    await editor.getByRole('button', { name: /Legend$/ }).click();
    await page.getByRole('option', { name: 'Hidden', exact: true }).click();
    await editor.getByRole('textbox', { name: 'Value', exact: true }).nth(1).fill('3e9');
    await editor.getByRole('button', { name: 'Done' }).click();
    await expect(editor).toBeHidden();
    await page.keyboard.press('ControlOrMeta+S');
    await expect(page.getByRole('status', { name: 'Save status' })).toHaveText('Saved');
    await page.reload();
    await expect(memory.locator('[data-frame-ready="true"]')).toHaveCount(1);
    await expect(memory.locator('[data-panel-legend]')).toHaveCount(0);
    const got = await request.get(`${BOARDS_API}/${uid}`);
    const body = (await got.json()) as {
      schema_version: number;
      spec: { panels: { vis: unknown }[] };
    };
    expect(body.schema_version).toBe(current);
    expect(body.spec.panels[0]?.vis).toEqual({
      kind: 'line',
      thresholds: {
        direction: 'above',
        steps: [
          { value: 1500000000, state: 'watch', label: '' },
          { value: 3000000000, state: 'degraded', label: 'High' },
        ],
      },
      legend: { mode: 'hidden' },
    });
  });

  test('e2e:board-thresholds-legend validation', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `E9 ${info.project.name} ${crypto.randomUUID()}`, E7_PANELS);
    const puts: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'PUT' && new URL(r.url()).pathname.startsWith(`${BOARDS_API}/`)) {
        puts.push(r.url());
      }
    });
    await page.goto(boardUrl(uid));
    await expect(panel(page, 'Memory').locator('[data-frame-ready="true"]')).toHaveCount(1);
    await page.getByRole('button', { name: 'Edit board' }).click();
    // The Edit grid is a lazy chunk; its panels replace the View grid's once it has loaded.
    await expect(page.locator('.react-grid-item')).toHaveCount(2);
    await page.getByRole('button', { name: 'Panel menu: Memory' }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit panel' });
    await editor.getByRole('textbox', { name: 'Value', exact: true }).first().fill('abc');
    await page.keyboard.press('ControlOrMeta+S');
    await expect(editor.getByText('Enter a number')).toBeVisible();
    await expect(editor.getByRole('status', { name: 'Save status' })).toHaveText(
      'Problems to fix before saving: 1',
    );
    expect(puts).toEqual([]);
  });

  test('e2e:board-stat-tile', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `E8 ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Free',
        text: GAUGE_ONE,
        grid: [0, 0, 4, 5],
        vis: {
          kind: 'stat',
          thresholds: {
            direction: 'below',
            steps: [{ value: 1.5e9, state: 'degraded', label: 'Low' }],
          },
        },
      },
      {
        id: 'p-2',
        title: 'Plain',
        text: 'scalar(vector(1)) / 0',
        grid: [4, 0, 4, 5],
        vis: { kind: 'stat' },
      },
    ]);
    await page.goto(boardUrl(uid));
    const free = panel(page, 'Free');
    const plain = panel(page, 'Plain');
    await expect(free.locator('[data-frame-ready="true"]')).toHaveCount(1);
    await expect(plain.locator('[data-frame-ready="true"]')).toHaveCount(1);
    const chip = free.locator('[data-stat-chip]');
    await expect(chip).toHaveAttribute('data-state', 'degraded');
    await expect(chip).toContainText('Degraded');
    const text = free.locator('[data-stat-threshold]');
    await expect(text).toHaveText('◉ Low');
    await expect(text).toHaveAttribute('data-crossed', '');
    await expect(plain.locator('[data-stat-chip]')).toHaveCount(0);
    await expect(plain.locator('[data-stat-threshold]')).toHaveCount(0);
    // A range series draws a sparkline in its band; a scalar draws none.
    await expect.poll(() => sparkInk(page, 'Free')).toBeGreaterThan(10);
    expect(await sparkInk(page, 'Plain')).toBe(0);
  });

  test('e2e:board-stat-low: no threshold text without room for it', async ({
    page,
    request,
  }, info) => {
    const vis = {
      kind: 'stat',
      thresholds: { direction: 'above', steps: [{ value: 1, state: 'failing', label: '' }] },
    };
    uid = await createBoard(request, `E8l ${info.project.name} ${crypto.randomUUID()}`, [
      { id: 'p-1', title: 'Low', text: GAUGE_ONE, grid: [0, 0, 3, 2], vis },
      { id: 'p-2', title: 'High', text: GAUGE_ONE, grid: [3, 0, 3, 5], vis },
    ]);
    await page.goto(boardUrl(uid));
    for (const [title, seen] of [
      ['Low', false],
      ['High', true],
    ] as const) {
      const text = panel(page, title).locator('[data-stat-threshold]');
      await expect(text).toHaveCSS('opacity', seen ? '1' : '0');
      // Seen, it is whole.
      const cut = await text.evaluate((el) => {
        const box = el.closest('[data-stat-stack]')?.getBoundingClientRect();
        return el.getBoundingClientRect().bottom > (box?.bottom ?? 0) + 0.5;
      });
      expect(cut, title).toBe(!seen);
    }
  });

  test('e2e:board-stat-graph-none', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    // #297: graph mode none draws the value alone; the same series with the default draws both.
    uid = await createBoard(request, `E8n ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'None',
        text: GAUGE_ONE,
        grid: [0, 0, 4, 5],
        vis: { kind: 'stat', options: { graphMode: 'none' } },
      },
      { id: 'p-2', title: 'Spark', text: GAUGE_ONE, grid: [4, 0, 4, 5], vis: { kind: 'stat' } },
    ]);
    await page.goto(boardUrl(uid));
    await expect(panel(page, 'None').locator('[data-frame-ready="true"]')).toHaveCount(1);
    await expect(panel(page, 'Spark').locator('[data-frame-ready="true"]')).toHaveCount(1);
    await expect.poll(() => sparkInk(page, 'Spark')).toBeGreaterThan(10);
    await expect.poll(() => bandInk(page, 'None', 'value')).toBeGreaterThan(40);
    expect(await sparkInk(page, 'None')).toBe(0);
  });

  // e2e:board-stat-instant (#292): an instant stat sends one instant query per refresh (no range
  // query) and shows its value alone, with no sparkline.
  test('e2e:board-stat-instant', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `E8i ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Now',
        text: GAUGE,
        grid: [0, 0, 4, 5],
        // Plain tiles: the edge of a filled one would count as a sparkline's ink.
        vis: { kind: 'stat', options: { queryType: 'instant', colourMode: 'value' } },
      },
    ]);
    const sent = { instant: 0, range: 0 };
    page.on('request', (r) => {
      const path = new URL(r.url()).pathname;
      if (path === '/api/dash/v1/query/promql/instant') sent.instant += 1;
      if (path === '/api/dash/v1/query/promql/range') sent.range += 1;
    });
    await page.goto(boardUrl(uid));
    await expect(panel(page, 'Now').locator('[data-frame-ready="true"]')).toHaveCount(1);
    await expect.poll(() => sent.instant).toBe(1);
    await expect.poll(() => bandInk(page, 'Now', 'value')).toBeGreaterThan(40);
    expect(await sparkInk(page, 'Now')).toBe(0);
    await page.getByRole('button', { name: 'Refresh now' }).click();
    await expect.poll(() => sent.instant).toBe(2);
    expect(sent.range).toBe(0);
  });

  test('e2e:board-stat-scroll', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    // #296: a stat scrolled out of view and back keeps its value and sparkline, also when the
    // browser dropped the canvas's backing store meanwhile (a lost and restored 2D context).
    uid = await createBoard(request, `E8s ${info.project.name} ${crypto.randomUUID()}`, [
      { id: 'p-1', title: 'Free', text: GAUGE, grid: [0, 0, 4, 5], vis: { kind: 'stat' } },
      { id: 'p-2', title: 'Tall', text: GAUGE, grid: [0, 5, 12, 40], vis: { kind: 'line' } },
      { id: 'p-3', title: 'Bottom', text: GAUGE, grid: [0, 45, 12, 6], vis: { kind: 'line' } },
    ]);
    await page.goto(boardUrl(uid));
    const free = panel(page, 'Free');
    await expect(free.locator('[data-frame-ready="true"]')).toHaveCount(1);
    await expect.poll(() => sparkInk(page, 'Free')).toBeGreaterThan(10);
    const spark = await sparkInk(page, 'Free');
    const value = await bandInk(page, 'Free', 'value');
    expect(value).toBeGreaterThan(40);
    const away = async (): Promise<void> => {
      await panel(page, 'Bottom').scrollIntoViewIfNeeded();
      await expect(free).not.toBeInViewport();
    };
    const back = async (): Promise<void> => {
      await free.scrollIntoViewIfNeeded();
      await expect(free).toBeInViewport();
    };
    await away();
    await back();
    await expect.poll(() => sparkInk(page, 'Free')).toBe(spark);
    expect(await bandInk(page, 'Free', 'value')).toBe(value);
    await away();
    await free
      .locator('[data-chart-frame] canvas')
      .first()
      .evaluate((c: HTMLCanvasElement) => {
        // What the browser does to a lost context: the bitmap is cleared, then `contextrestored`.
        c.getContext('2d')?.clearRect(0, 0, c.width, c.height);
        c.dispatchEvent(new Event('contextrestored'));
      });
    await back();
    await expect.poll(() => sparkInk(page, 'Free')).toBe(spark);
    expect(await bandInk(page, 'Free', 'value')).toBe(value);
    // A browser may drop an off-screen canvas's bitmap with no context event at all (#296):
    // coming back into view repaints it.
    await away();
    await free
      .locator('[data-chart-frame] canvas')
      .first()
      .evaluate((c: HTMLCanvasElement) => {
        c.getContext('2d')?.clearRect(0, 0, c.width, c.height);
      });
    await back();
    await expect.poll(() => sparkInk(page, 'Free')).toBe(spark);
    expect(await bandInk(page, 'Free', 'value')).toBe(value);
  });
});

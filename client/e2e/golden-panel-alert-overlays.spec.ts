/**
 * `golden:panel-alert-overlays` (#526 part B §5; ALR-092, ALR-093): the board of
 * `e2e:panel-alert-overlays` part B, its lanes showing maintenance and unknown spans, and a range
 * rule over −5–15 on a line pinned to 0–10, in the dark and light themes, in greyscale (the panel
 * through `grayscale(1)`) and under forced colours. Besides the pixels: in greyscale and forced
 * colours the only rows of the plot drawn edge to edge in the alert line's colour are the alert
 * line's; a series pixel inside the firing tint keeps the colour it has without the tint; the
 * straddling range fills the pinned plot and its chip reads ↑↓. Chromium only (pixel goldens,
 * T05-005).
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import type { PanelInput } from './boardApi.ts';
import { boardUrl, HIST, P99, panel, withBoard } from './inspectorBoards.ts';

const OVERLAYS = '**/api/dash/v1/alerting/boards/*/overlays?*';
const H = (h: number, m: number, s = 0): number => Date.UTC(2026, 10, 19, h, m, s);
const FROM = H(12, 0);
const TO = H(13, 0);

const SECONDS = { id: 'seconds' };
const PANELS: PanelInput[] = [
  {
    id: 'p1',
    title: 'p99 latency',
    text: P99,
    grid: [0, 0, 8, 9],
    vis: {
      kind: 'line',
      unit: SECONDS,
      thresholds: {
        direction: 'above',
        steps: [
          { value: 1.2, state: 'watch', label: '' },
          { value: 2, state: 'degraded', label: '' },
        ],
      },
    },
  },
  {
    id: 'p3',
    title: 'p99 pinned',
    text: P99,
    grid: [0, 9, 8, 7],
    vis: { kind: 'line', unit: SECONDS, axes: { left: { min: 0, max: 10 } } },
  },
];
/** #646: time bars, whose three series are a stack, and a bar chart both ways. */
const BARS: PanelInput[] = [
  {
    id: 'b1',
    title: 'p99 bars',
    text: P99,
    grid: [0, 0, 8, 8],
    vis: { kind: 'bars', unit: SECONDS },
  },
  ...(['horizontal', 'vertical'] as const).map((orientation, i): PanelInput => ({
    id: `b${String(i + 2)}`,
    title: `p99 ${orientation}`,
    text: P99,
    grid: [4 * i, 8, 4, 8],
    vis: { kind: 'barchart', unit: SECONDS, options: { orientation, reducer: 'last' } },
  })),
];

/** #856: the kinds whose plot is cells, each large and small. */
const STATE = (from: number, to: number, text: string, state: string) => ({
  match: { kind: 'range', from, to },
  text,
  colour: { role: 'state', state },
});
const CELLS: PanelInput[] = [
  ...([8, 4] as const).map((size, i): PanelInput => ({
    id: `c${String(i + 1)}`,
    title: 'latency buckets',
    text: HIST,
    grid: [0, 8 * i, size, size],
    vis: { kind: 'heatmap' },
  })),
  ...([8, 4] as const).map((size, i): PanelInput => ({
    id: `c${String(i + 3)}`,
    title: 'p99 state',
    text: P99,
    grid: [4 * i, 12 - 4 * i, size, size],
    vis: {
      kind: 'stateTimeline',
      options: { mappings: [STATE(-1, 0.5, 'Ok', 'ok'), STATE(0.5, 99, 'Degraded', 'degraded')] },
    },
  })),
];

const COUNTS = {
  total: 5,
  firing: 0,
  silenced: 0,
  maintenance: 0,
  pending: 0,
  nodata: 0,
  error: 0,
};
type Rule = Record<string, unknown>;

function rule(uid: string, title: string, panelId: string, over: Rule = {}): Rule {
  return {
    uid,
    kind: 'threshold',
    for: '5m',
    title,
    severity: 'SEV2',
    paused: false,
    condition: { type: 'threshold', ref: 'A', op: 'above', value: 1.5 },
    queryRefs: ['A'],
    panels: [{ panel: panelId, refs: ['A'], link: { state: 'inSync' } }],
    state: 'normal',
    counts: COUNTS,
    problem: 'exact',
    problemKeys: [],
    spans: [],
    steps: [],
    marks: [],
    truncated: false,
    ...over,
  };
}

const span = (from: number, to: number | null, state: string) => ({
  from,
  to,
  clipped: false,
  state,
});
const NO_DATA = { type: 'noData', ref: 'A', over: '10m' };

function body(): Rule {
  return {
    board: 'b',
    from: FROM,
    to: TO,
    rules: [
      rule('r-1', 'checkout p99', 'p1', {
        state: 'firing',
        counts: { ...COUNTS, firing: 3 },
        spans: [span(H(12, 22), H(12, 31), 'firing'), span(H(12, 40), null, 'firing')],
        steps: [
          { at: H(12, 22), n: 1 },
          { at: H(12, 40), n: 3 },
        ],
        marks: [
          { at: H(12, 22), kind: 'onset' },
          { at: H(12, 31), kind: 'resolved' },
          { at: H(12, 40), kind: 'onset' },
        ],
      }),
      rule('r-2', 'checkout window', 'p1', {
        condition: NO_DATA,
        state: 'maintenance',
        spans: [span(H(12, 5), H(12, 15), 'maintenance')],
      }),
      rule('r-3', 'checkout scrape', 'p1', {
        condition: NO_DATA,
        state: 'pending',
        spans: [span(H(12, 30), H(12, 50), 'unknown'), span(H(12, 50), null, 'pending')],
      }),
      rule('r-4', 'checkout four', 'p1', { condition: NO_DATA }),
      rule('r-5', 'checkout five', 'p1', {
        condition: NO_DATA,
        state: 'error',
        spans: [span(H(12, 10), H(12, 20), 'error')],
      }),
      rule('r-8', 'pinned range', 'p3', {
        kind: 'range',
        severity: 'SEV1',
        condition: { type: 'range', ref: 'A', op: 'inside', low: -5, high: 15 },
      }),
    ],
  };
}

/** The bars' rule: firing twice as the line's; on the bar charts it shows its line alone. */
function barsBody(): Rule {
  const [first] = body()['rules'] as Rule[];
  const link = { state: 'inSync' };
  return {
    ...body(),
    rules: [
      {
        ...first,
        problemKeys: [],
        condition: { type: 'threshold', ref: 'A', op: 'above', value: 0.5 },
        panels: ['b1', 'b2', 'b3'].map((panel) => ({ panel, refs: ['A'], link })),
      },
    ],
  };
}

/** The cells' rules: firing, silenced, no data and a fold; one alone on the small panels. */
function cellsBody(): Rule {
  const [first, , , four, error] = body()['rules'] as Rule[];
  const link = { state: 'inSync' };
  const on = (...ids: string[]) => ids.map((panel) => ({ panel, refs: ['A'], link }));
  return {
    ...body(),
    rules: [
      { ...first, problemKeys: [], panels: on('c1', 'c2', 'c3', 'c4') },
      {
        ...four,
        uid: 'r-2',
        title: 'checkout silenced',
        state: 'silenced',
        spans: [span(H(12, 5), H(12, 15), 'silenced')],
        panels: on('c1', 'c3'),
      },
      {
        ...four,
        uid: 'r-3',
        title: 'checkout scrape',
        state: 'nodata',
        spans: [span(H(12, 45), null, 'nodata')],
        panels: on('c1', 'c3'),
      },
      { ...four, panels: on('c1', 'c3') },
      { ...error, panels: on('c1', 'c3') },
    ],
  };
}

async function settle(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.evaluate(() => {
    document.getAnimations().forEach((a) => {
      a.finish();
    });
  });
  await page.waitForTimeout(300);
}

/** The panel shows exactly these rules' labels, each in its plot. */
async function expectChips(page: Page, id: string, texts: string[]): Promise<void> {
  const p = panel(page, id);
  const chips = p.locator('[data-alert-chip]');
  await expect(chips).toContainText(texts);
  const { frame, x, y, w, h } = await plotOf(p);
  const at = await frame.boundingBox();
  for (const chip of await chips.all()) {
    await expect(chip).toBeVisible();
    const c = await chip.boundingBox();
    if (at === null || c === null) throw new Error(`no label on ${id}`);
    expect(c.x).toBeGreaterThanOrEqual(at.x + x - 1);
    expect(c.x + c.width).toBeLessThanOrEqual(at.x + x + w + 1);
    expect(c.y).toBeGreaterThanOrEqual(at.y + y - 1);
    expect(c.y + c.height).toBeLessThanOrEqual(at.y + y + h + 1);
  }
}

/** The panel's chart frame and its plot rect (frame-relative CSS px). */
async function plotOf(p: Locator) {
  const frame = p.locator('[data-chart-frame][data-frame-ready="true"]');
  const [x = 0, y = 0, w = 0, h = 0] =
    (await frame.getAttribute('data-plot'))?.split(',').map(Number) ?? [];
  return { frame, x, y, w, h };
}

/** The RGBA rows of a screenshot, decoded in the page. */
async function pixels(page: Page, png: Buffer): Promise<{ w: number; data: number[] }> {
  return page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext('2d');
    if (ctx === null) return { w: 0, data: [] };
    ctx.drawImage(img, 0, 0);
    return { w: img.width, data: [...ctx.getImageData(0, 0, img.width, img.height).data] };
  }, png.toString('base64'));
}

const near = (a: readonly number[], b: readonly number[], tol = 6): boolean =>
  a.every((v, i) => Math.abs(v - (b[i] ?? 0)) <= tol);

/**
 * The plot rows drawn edge to edge (bar the notch at the right end) in one colour, each row in the
 * colour of its own left end; the baseline (the plot's last row) left out. The tint changes the
 * background and the canvas' grid where it lies, so only a line over the canvas can be one colour
 * across. Also the rows the alert line covers.
 */
async function solidRows(page: Page, p: Locator): Promise<{ rows: number[]; line: number[] }> {
  const { frame, x, y, w, h } = await plotOf(p);
  const img = await pixels(page, await frame.screenshot());
  const box = await p
    .locator('[data-alert-line]')
    .first()
    .evaluate((el) => {
      const host = el.closest('[data-chart-frame]');
      const r = el.getBoundingClientRect();
      const top = host?.getBoundingClientRect().top ?? 0;
      return { top: r.top - top, bottom: r.bottom - top };
    });
  const line: number[] = [];
  for (let r = Math.floor(box.top); r < Math.ceil(box.bottom); r++) line.push(r);
  const at = (cx: number, cy: number): number[] => {
    const k = (cy * img.w + cx) * 4;
    return img.data.slice(k, k + 4);
  };
  const rows: number[] = [];
  const last = Math.round(y + h) - 1;
  for (let r = Math.ceil(y); r < last; r++) {
    const ink = at(Math.ceil(x) + 1, r);
    let solid = true;
    for (let c = Math.ceil(x) + 1; c < Math.floor(x + w) - 14; c++) {
      if (!near(at(c, r), ink)) {
        solid = false;
        break;
      }
    }
    if (solid) rows.push(r);
  }
  return { rows, line };
}

async function checkoutKey(request: APIRequestContext): Promise<string> {
  const r = await request.post('/api/dash/v1/query/promql/range?tenant=demo', {
    data: { query: P99, from: FROM, to: TO, width_px: 600 },
    headers: { Accept: 'application/json' },
  });
  const b = (await r.json()) as { frames?: { key: string; labels: Record<string, string> }[] };
  return (b.frames ?? []).find((s) => s.labels['job'] === 'shop/checkout')?.key ?? '';
}

test.describe('golden:panel-alert-overlays (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  test('golden:panel-alert-overlays', async ({ page, request }) => {
    test.setTimeout(180_000);
    const key = await checkoutKey(request);
    const state = { off: false };
    await page.route(OVERLAYS, async (route) => {
      const b = body();
      if (state.off) (b as { rules: unknown[] }).rules = [];
      const rules = (b as { rules: Rule[] }).rules;
      const first = rules[0];
      if (first !== undefined) first['problemKeys'] = [key];
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(b),
      });
    });
    await withBoard(
      page,
      request,
      'alerts golden',
      PANELS,
      (uid) => boardUrl(uid, FROM, TO),
      async () => {
        const p1 = panel(page, 'p1');
        const p3 = panel(page, 'p3');
        await expect(p1.locator('[data-alert-layer]')).toHaveCount(1, { timeout: 30_000 });
        await expect(p3.locator('[data-alert-layer]')).toHaveCount(1);
        await expectChips(page, 'p1', ['SEV2 > 1.5 s · 5m']);
        await expectChips(page, 'p3', ['SEV1']);
        for (const theme of ['dark', 'light', 'greyscale', 'forced'] as const) {
          await page.emulateMedia({ forcedColors: theme === 'forced' ? 'active' : 'none' });
          await page.evaluate((t) => {
            document.documentElement.dataset['theme'] = t === 'light' ? 'light' : 'dark';
            for (const id of ['p1', 'p3']) {
              const el = document.querySelector<HTMLElement>(`[data-panel-id="${id}"]`);
              if (el !== null) el.style.filter = t === 'greyscale' ? 'grayscale(1)' : '';
            }
          }, theme);
          await settle(page);
          await expect.soft(p1).toHaveScreenshot(`panel-alert-overlays-${theme}.png`);
          await expect.soft(p3).toHaveScreenshot(`panel-alert-straddle-${theme}.png`);
          if (theme === 'greyscale' || theme === 'forced') {
            const { rows, line } = await solidRows(page, p1);
            expect(rows.length).toBeGreaterThan(0);
            expect(rows.filter((r) => !line.includes(r))).toEqual([]);
          }
        }
        await page.emulateMedia({ forcedColors: 'none' });
        await page.evaluate(() => {
          document.documentElement.dataset['theme'] = 'dark';
          for (const el of document.querySelectorAll<HTMLElement>('[data-panel-id]'))
            el.style.filter = '';
        });
        await settle(page);

        // The straddling range: an area over the whole pinned plot, its chip ↑↓ at the top.
        const chip = p3.locator('[data-alert-rule-line="r-8"] [data-alert-chip]');
        await expect(chip).toHaveText(/^↑↓ /);
        const plot3 = await plotOf(p3);
        const img3 = await pixels(page, await plot3.frame.screenshot());
        const at3 = (cx: number, cy: number): number[] => {
          const k = (cy * img3.w + cx) * 4;
          return img3.data.slice(k, k + 4);
        };
        const corners = [
          at3(Math.round(plot3.x + 3), Math.round(plot3.y + 3)),
          at3(Math.round(plot3.x + plot3.w / 2), Math.round(plot3.y + plot3.h - 6)),
        ];
        expect(near(corners[0] ?? [], corners[1] ?? [], 10)).toBe(true);

        // A series pixel inside the tint keeps its colour: 12:55 with and without the alerts.
        const tinted = await plotOf(p1);
        const col = Math.round(tinted.x + ((H(12, 55) - FROM) / (TO - FROM)) * tinted.w);
        const withTint = await pixels(page, await tinted.frame.screenshot());
        state.off = true;
        await page.getByRole('button', { name: 'Refresh now' }).click();
        await expect(p1.locator('[data-alert-layer]')).toHaveCount(0);
        await settle(page);
        const plain = await plotOf(p1);
        const without = await pixels(page, await plain.frame.screenshot());
        // The series' row in the plain frame: the pixel most unlike the plot's background.
        const px = (img: { w: number; data: number[] }, cx: number, cy: number): number[] => {
          const k = (cy * img.w + cx) * 4;
          return img.data.slice(k, k + 4);
        };
        const bg = px(without, col, Math.round(plain.y + 2));
        let best = Math.round(plain.y);
        let far = -1;
        for (let r = Math.ceil(plain.y); r < Math.floor(plain.y + plain.h) - 1; r++) {
          const d = px(without, col, r).reduce((s, v, i) => s + Math.abs(v - (bg[i] ?? 0)), 0);
          if (d > far) {
            far = d;
            best = r;
          }
        }
        // The same series point with the band: the plot is shorter by the lanes, the value scaled.
        const rowWith = Math.round(tinted.y + ((best - plain.y) / plain.h) * tinted.h);
        const series = px(without, col, best);
        const candidates = [-1, 0, 1].map((d) => px(withTint, col, rowWith + d));
        expect(candidates.some((c) => near(c, series, 12))).toBe(true);
      },
    );
  });

  test('golden:panel-alert-overlays bars', async ({ page, request }) => {
    test.setTimeout(180_000);
    await page.route(OVERLAYS, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(barsBody()),
      }),
    );
    await withBoard(
      page,
      request,
      'alerts golden bars',
      BARS,
      (uid) => boardUrl(uid, FROM, TO),
      async () => {
        const names = { b1: 'bars', b2: 'barchart-horizontal', b3: 'barchart-vertical' } as const;
        for (const id of ['b1', 'b2', 'b3'] as const) {
          await expect(panel(page, id).locator('[data-alert-layer]')).toHaveCount(1, {
            timeout: 30_000,
          });
        }
        // A stack has no line, a bar chart no time.
        await expect(panel(page, 'b1').locator('[data-alert-line]')).toHaveCount(0);
        await expect(panel(page, 'b1').locator('[data-alert-lane]')).toHaveCount(1);
        // The rule's label is on each (#883): a picture's tolerance lets one through that is gone.
        for (const id of ['b1', 'b2', 'b3']) await expectChips(page, id, ['SEV2 > 500 ms · 5m']);
        for (const id of ['b2', 'b3']) {
          await expect(panel(page, id).locator('[data-alert-line]')).toHaveCount(1);
          await expect(panel(page, id).locator('[data-alert-lane]')).toHaveCount(0);
        }
        for (const theme of ['dark', 'light'] as const) {
          await page.evaluate((t) => {
            document.documentElement.dataset['theme'] = t;
          }, theme);
          await settle(page);
          for (const id of ['b1', 'b2', 'b3'] as const) {
            await expect
              .soft(panel(page, id))
              .toHaveScreenshot(`panel-alert-${names[id]}-${theme}.png`);
          }
        }
      },
    );
  });

  test('golden:panel-alert-overlays cells', async ({ page, request }) => {
    test.setTimeout(180_000);
    await page.route(OVERLAYS, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(cellsBody()),
      }),
    );
    await withBoard(
      page,
      request,
      'alerts golden cells',
      CELLS,
      (uid) => boardUrl(uid, FROM, TO),
      async () => {
        const names = {
          c1: 'heatmap',
          c2: 'heatmap-small',
          c3: 'states',
          c4: 'states-small',
        } as const;
        for (const theme of ['dark', 'light'] as const) {
          await page.evaluate((t) => {
            document.documentElement.dataset['theme'] = t;
          }, theme);
          for (const id of ['c1', 'c2', 'c3', 'c4'] as const) {
            const p = panel(page, id);
            // Clear of the header that stays on top.
            await p.evaluate((el) => {
              el.scrollIntoView({ block: 'center' });
            });
            // The marks under the plot; no alert line or chip over the cells.
            await expect(p.locator('[data-alert-lane]')).toHaveCount(
              id === 'c1' || id === 'c3' ? 4 : 1,
              {
                timeout: 30_000,
              },
            );
            await expect(p.locator('[data-alert-line], [data-alert-chip]')).toHaveCount(0);
            await settle(page);
            await expect.soft(p).toHaveScreenshot(`panel-alert-${names[id]}-${theme}.png`);
          }
        }
      },
    );
  });
});

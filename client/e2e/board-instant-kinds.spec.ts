/**
 * e2e:board-instant-kinds (#551; T22-020, T21-012, VIZ-090) against the PulsusDB fake through the
 * http-mode BFF: a bar chart and a histogram with `queryType: 'instant'` send one instant query each
 * at the window's end and no range query. The bar chart draws one bar per series from its one sample
 * (`instant-bars`); the histogram bins one value per series (`instant-pods`, width 10).
 *
 * #563: an Instant bar chart of `sum by (pod) (increase(m[$__range]))` sends the window's length as
 * `range_ms`; the instant route plans `[1h]` as the range route does, and draws one bar per pod equal
 * to the range route's value at the window's end (`instant-range-bars`, `instant-range-bars-range`).
 */
import { expect, test, type Locator, type Page, type Request } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { fakeRequests } from './fake.ts';

/** The window the transcripts were written on: 1 h from 2026-01-01T00:00Z. */
const FROM_MS = Date.UTC(2026, 0, 1);
const TO_MS = FROM_MS + 3_600_000;
const iso = (ms: number): string => encodeURIComponent(new Date(ms).toISOString());
const WIN = `from=${iso(FROM_MS)}&to=${iso(TO_MS)}&refresh=off`;
const INSTANT = '/api/dash/v1/query/promql/instant';
const RANGE = '/api/dash/v1/query/promql/range';
const sec = (ms: number): number => ms / 1000;

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

/** The browser's PromQL requests of `query`, by route. */
function track(page: Page, query: string): { instant: number; range: number } {
  const n = { instant: 0, range: 0 };
  page.on('request', (r: Request) => {
    if (r.method() !== 'POST') return;
    const path = new URL(r.url()).pathname;
    if (path !== INSTANT && path !== RANGE) return;
    const body = r.postDataJSON() as { query?: unknown } | null;
    if (body?.query !== query) return;
    if (path === INSTANT) n.instant += 1;
    else n.range += 1;
  });
  return n;
}

test.describe('e2e:board-instant-kinds (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 1000 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('bar chart', async ({ page, request }, info) => {
    uid = await createBoard(request, `Instant bars ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Pods now',
        text: 'inst_bars',
        grid: [0, 0, 6, 10],
        vis: { kind: 'barchart', options: { queryType: 'instant' } },
      },
    ]);
    const sent = track(page, 'inst_bars');
    await page.goto(`/t/demo/board/${uid}?${WIN}`);
    const bars = panel(page, 'Pods now');
    await expect(bars).toHaveAttribute('data-panel-vis', 'barchart');
    await expect
      .poll(() => bars.getByRole('listbox').getByRole('option').allTextContents())
      .toEqual(['b: 9', 'a: 5', 'c: 2']);
    await expect.poll(() => sent.instant).toBe(1);
    expect(sent.range).toBe(0);
    const fake = await fakeRequests(request, { path: '/api/v1/query', query: 'inst_bars' });
    expect(fake.length).toBeGreaterThan(0);
    for (const r of fake) expect(Number(r.time)).toBe(sec(TO_MS));
    expect(
      await fakeRequests(request, { path: '/api/v1/query_range', query: 'inst_bars' }),
    ).toEqual([]);
  });

  test('bar chart over $__range', async ({ page, request }, info) => {
    const text = 'sum by (pod) (increase(inst_range_total[$__range]))';
    const planned = 'sum by (pod) (increase(inst_range_total[1h]))';
    uid = await createBoard(request, `Instant range ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Pods over the window',
        text,
        grid: [0, 0, 6, 10],
        vis: { kind: 'barchart', options: { queryType: 'instant' } },
      },
    ]);
    const bodies: unknown[] = [];
    page.on('request', (r: Request) => {
      if (r.method() === 'POST' && new URL(r.url()).pathname === INSTANT)
        bodies.push(r.postDataJSON());
    });
    const sent = track(page, text);
    await page.goto(`/t/demo/board/${uid}?${WIN}`);
    const bars = panel(page, 'Pods over the window');
    await expect(bars).toHaveAttribute('data-panel-vis', 'barchart');
    await expect
      .poll(() => bars.getByRole('listbox').getByRole('option').allTextContents())
      .toEqual(['b: 120', 'a: 40', 'c: 7']);
    await expect.poll(() => sent.instant).toBe(1);
    expect(sent.range).toBe(0);
    expect(bodies).toContainEqual(
      expect.objectContaining({ query: text, at: TO_MS, range_ms: TO_MS - FROM_MS }),
    );
    const fake = await fakeRequests(request, { path: '/api/v1/query', query: planned });
    expect(fake.length).toBeGreaterThan(0);
    for (const r of fake) expect(Number(r.time)).toBe(sec(TO_MS));
    // The range route over the same window: its value at the window's end is each bar's.
    const res = await request.post(`${RANGE}?tenant=demo`, {
      data: { query: text, from: FROM_MS, to: TO_MS, width_px: 1200, step_ms: 1_800_000 },
    });
    expect(res.status()).toBe(200);
    const body = (await res.json()) as {
      planned: { query: string };
      frames: { labels: Record<string, string>; timestamps: number[]; values: number[] }[];
    };
    expect(body.planned.query).toBe(planned);
    const atEnd = Object.fromEntries(
      body.frames.map((f): [string, number | undefined] => [
        f.labels['pod'] ?? '',
        f.values[f.timestamps.indexOf(TO_MS)],
      ]),
    );
    expect(atEnd).toEqual({ a: 40, b: 120, c: 7 });
  });

  test('histogram', async ({ page, request }, info) => {
    uid = await createBoard(request, `Instant hist ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Pods histogram',
        text: 'inst_pods',
        grid: [0, 0, 6, 10],
        vis: {
          kind: 'histogram',
          options: { queryType: 'instant', binMode: 'width', binWidth: 10 },
        },
      },
    ]);
    const sent = track(page, 'inst_pods');
    await page.goto(`/t/demo/board/${uid}?${WIN}`);
    const hist = panel(page, 'Pods histogram');
    await expect(hist.locator('[data-hist-result="frame"]')).toHaveCount(1);
    const list = hist.locator('[data-bin-list]');
    const counts = async (): Promise<string[]> =>
      (await list.getByRole('option').allTextContents()).map((s) =>
        s.replace(/: (\d+) values?,.*$/, ': $1').replace(/: empty bin$/, ': 0'),
      );
    await expect.poll(counts).toEqual(['0 – 10: 1', '10 – 20: 3', '20 – 30: 2']);
    // Shift+T: the bins as a table.
    await list.focus();
    await page.keyboard.press('Shift+T');
    await expect(hist.getByRole('grid')).toBeVisible();
    await expect.poll(() => sent.instant).toBe(1);
    expect(sent.range).toBe(0);
    const fake = await fakeRequests(request, { path: '/api/v1/query', query: 'inst_pods' });
    expect(fake.length).toBeGreaterThan(0);
    for (const r of fake) expect(Number(r.time)).toBe(sec(TO_MS));
  });
});

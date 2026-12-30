/**
 * `e2e:viewport-firing-bands` (#647 §5; ALR-040): Explore over the http-mode BFF, the overlay read
 * answered by `page.route` (the acceptance rule for its query's hashes, no rule otherwise). The
 * acceptance: a rule on checkout's error ratio that fired twice in the window draws two ⚠ at the
 * onsets, its alert line and chip, a tint behind each firing interval and the lane's options. No
 * request per keystroke; another query's run hides everything while pending and reads once when
 * shown; the chart as bars marks the same (#856); a failed read says "Alerts unavailable"; a LogQL metric query draws its layer too; axe
 * clean in both themes. The fake's ratio rises from 0 to 4.13 % through hour 12, so the threshold
 * here is 0.03.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type Route } from '@playwright/test';
import { queryHash } from '../src/alerts/links/hash.ts';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { animationsDone } from './helpers.ts';

const OVERLAYS = '**/api/dash/v1/alerting/explore/overlays?*';
const RANGE = '**/api/dash/v1/query/promql/range*';

const H = (h: number, m: number): number => Date.UTC(2026, 0, 1, h, m);
const FROM = H(12, 0);
const TO = H(13, 0);
const T = 'checkout_error_ratio';
const T2 = 'checkout_error_ratio * 1';
const LOGQL = 'sum by (level) (count_over_time({app="checkout"}[1m]))';

const hashes = (lang: string, text: string): string[] =>
  ['A', 'B', 'C', 'D'].map((ref) => queryHash([{ ref, lang, text }], [ref]));

const iso = (ms: number): string => encodeURIComponent(new Date(ms).toISOString());
const metricsUrl = (q: string): string =>
  `/t/demo/query/promql?from=${iso(FROM)}&to=${iso(TO)}&refresh=off&q=${encodeURIComponent(q)}`;
const logsUrl = (q: string): string =>
  `/t/demo/query/logql?from=${iso(FROM)}&to=${iso(TO)}&refresh=off&q=${encodeURIComponent(q)}`;

const firing = (from: number, to: number) => ({ from, to, clipped: false, state: 'firing' });

/** The acceptance rule: checkout error rate above 0.03, SEV2, fired 12:10–12:20 and 12:35–12:45. */
const RULE = {
  uid: 'r-ratio',
  kind: 'threshold',
  for: '5m',
  title: 'checkout error rate',
  severity: 'SEV2',
  paused: false,
  condition: { type: 'threshold', ref: 'A', op: 'above', value: 0.03 },
  queryRefs: ['A'],
  panels: [{ panel: 'explore', refs: ['A'], link: { state: 'inSync' } }],
  state: 'normal',
  counts: { total: 1, firing: 0, silenced: 0, maintenance: 0, pending: 0, nodata: 0, error: 0 },
  problem: 'exact',
  problemKeys: [],
  spans: [firing(H(12, 10), H(12, 20)), firing(H(12, 35), H(12, 45))],
  steps: [],
  marks: [
    { at: H(12, 10), kind: 'onset' },
    { at: H(12, 20), kind: 'resolved' },
    { at: H(12, 35), kind: 'onset' },
    { at: H(12, 45), kind: 'resolved' },
  ],
  truncated: false,
};

interface Served {
  fail: boolean;
  /** Every overlay request's hashes, in order. */
  readonly requests: string[][];
}

/** Answers the overlay read: the rule for T's or the LogQL query's hashes, else none; or 503. */
async function serve(page: Page, s: Served): Promise<void> {
  const covered = new Set([hashes('promql', T)[0], hashes('logql', LOGQL)[0]]);
  await page.route(OVERLAYS, async (route: Route) => {
    const u = new URL(route.request().url());
    const hs = u.searchParams.getAll('hash');
    s.requests.push(hs);
    if (s.fail) {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            code: 'unavailable',
            message: 'unavailable',
            hint: { reason: 'store_unavailable' },
          },
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        tenant: u.searchParams.get('tenant'),
        from: Number(u.searchParams.get('from')),
        to: Number(u.searchParams.get('to')),
        rules: covered.has(hs[0]) ? [RULE] : [],
      }),
    });
  });
}

const frame = (page: Page) => page.locator('[data-chart-frame][data-frame-ready="true"]').first();
const layer = (page: Page) => page.locator('[data-alert-layer]');
const badge = (page: Page) => page.getByRole('button', { name: /^Alerts: / });
const editor = (page: Page) => page.getByRole('textbox', { name: 'PromQL query' });

/** The plot box of the chart: page x, y, width, height and the value axis. */
async function plotBox(page: Page) {
  const f = frame(page);
  const box = await f.boundingBox();
  const [x = 0, y = 0, w = 0, h = 0] =
    (await f.getAttribute('data-plot'))?.split(',').map(Number) ?? [];
  const [min = 0, max = 1] =
    (await f.getAttribute('data-value-axis'))?.split(',').map(Number) ?? [];
  if (box === null) throw new Error('no chart');
  return { left: box.x, top: box.y, x, y, w, h, min, max };
}

async function axeClean(page: Page): Promise<void> {
  // The controls' colours change over a transition (a theme change, the current page's link):
  // measured during it, their contrast is wrong.
  await animationsDone(page);
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  const bad = r.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
  expect(bad).toEqual([]);
}

/** The mean RGB of a 4×4 patch centred at each point of the chart frame's screenshot. */
async function patches(page: Page, points: readonly (readonly [number, number])[]) {
  const shot = await frame(page).screenshot();
  return page.evaluate(
    async ({ png, points }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${png}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d');
      if (ctx === null) return [];
      ctx.drawImage(img, 0, 0);
      return points.map(([x, y]) => {
        const d = ctx.getImageData(Math.round(x) - 2, Math.round(y) - 2, 4, 4).data;
        const sum = [0, 0, 0];
        for (let i = 0; i < d.length; i += 4) {
          sum[0] = (sum[0] ?? 0) + (d[i] ?? 0);
          sum[1] = (sum[1] ?? 0) + (d[i + 1] ?? 0);
          sum[2] = (sum[2] ?? 0) + (d[i + 2] ?? 0);
        }
        return sum.map((v) => v / 16);
      });
    },
    { png: shot.toString('base64'), points },
  );
}

test.describe('e2e:viewport-firing-bands (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  test('acceptance: two bands, the line, two ⚠ and the lane; keystrokes; a delayed run; 503; logs', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const s: Served = { fail: false, requests: [] };
    await serve(page, s);
    await page.goto(metricsUrl(T));
    await expect(layer(page)).toHaveCount(1, { timeout: 30_000 });
    expect(s.requests).toHaveLength(1);
    expect(s.requests[0]).toEqual(hashes('promql', T));
    await expect(badge(page)).toHaveText(/○ Normal/);

    const b = await plotBox(page);
    const xOf = (t: number): number => b.x + ((t - FROM) / (TO - FROM)) * b.w;
    const yOf = (v: number): number => b.y + (1 - (v - b.min) / (b.max - b.min)) * b.h;

    // Two ⚠ at the onsets, ✓ at the resolutions.
    const marks = async (kind: string) =>
      page
        .locator(`[data-alert-mark="${kind}"]`)
        .evaluateAll((els) => els.map((e) => Number(e.getAttribute('x'))));
    const onsets = await marks('onset');
    expect(onsets).toHaveLength(2);
    expect(Math.abs((onsets[0] ?? 0) - xOf(H(12, 10)))).toBeLessThanOrEqual(1);
    expect(Math.abs((onsets[1] ?? 0) - xOf(H(12, 35)))).toBeLessThanOrEqual(1);
    expect(await marks('resolved')).toHaveLength(2);

    // The alert line at 0.03 and its chip, in the unit of a metric that ends in _ratio.
    await expect(page.locator('[data-alert-line]')).toHaveCount(1);
    const lineY = await page.locator('[data-alert-line]').evaluate((el) => {
      const host = el.closest('[data-chart-frame]');
      const r = el.getBoundingClientRect();
      return r.top + r.height / 2 - (host?.getBoundingClientRect().top ?? 0);
    });
    expect(Math.abs(lineY - yOf(0.03))).toBeLessThanOrEqual(1);
    await expect(page.getByRole('button', { name: '⚠ SEV2 > 3 % · 5m' })).toBeVisible();

    // The tint: each band's middle differs from a patch 20 px outside it.
    const y = b.y + b.h * 0.1;
    const px = await patches(page, [
      [xOf(H(12, 15)), y],
      [xOf(H(12, 10)) - 20, y],
      [xOf(H(12, 40)), y],
      [xOf(H(12, 45)) + 20, y],
    ]);
    const differs = (a: number[] | undefined, c: number[] | undefined): boolean =>
      [0, 1, 2].some((k) => Math.abs((a?.[k] ?? 0) - (c?.[k] ?? 0)) >= 3);
    expect(differs(px[0], px[1])).toBe(true);
    expect(differs(px[2], px[3])).toBe(true);

    // The lane's options, named from each span.
    const options = await page
      .getByRole('listbox', { name: 'Alert timeline' })
      .getByRole('option')
      .allTextContents();
    expect(options).toEqual([
      'checkout error rate, Firing, 12:10 to 12:20',
      'checkout error rate, Firing, 12:35 to 12:45',
    ]);

    for (const theme of ['dark', 'light'] as const) {
      await page.evaluate((t) => {
        document.documentElement.dataset['theme'] = t;
      }, theme);
      await axeClean(page);
    }

    // Keystrokes: the draft only, no read.
    await editor(page).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' * 1.0000000');
    await page.waitForTimeout(500);
    expect(s.requests).toHaveLength(1);

    // A delayed run of another query: hidden while pending, then one read, nothing drawn.
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    await page.route(RANGE, async (route: Route) => {
      await held;
      await route.fallback();
    });
    await editor(page).fill(T2);
    await page.getByRole('button', { name: 'Run' }).click();
    await expect(layer(page)).toHaveCount(0);
    await expect(badge(page)).toHaveCount(0);
    expect(s.requests).toHaveLength(1);
    release();
    await expect.poll(() => s.requests.length).toBe(2);
    expect(s.requests[1]).toEqual(hashes('promql', T2));
    await expect(frame(page)).toBeVisible();
    await page.waitForTimeout(300);
    await expect(layer(page)).toHaveCount(0);
    await expect(badge(page)).toHaveCount(0);
    await page.unroute(RANGE);

    // A failed read: "Alerts unavailable", nothing drawn.
    s.fail = true;
    await page.goto(metricsUrl(T));
    await expect(page.getByRole('status').filter({ hasText: 'Alerts unavailable' })).toBeVisible({
      timeout: 30_000,
    });
    await expect(layer(page)).toHaveCount(0);

    // A LogQL metric query: its layer.
    s.fail = false;
    await page.goto(logsUrl(LOGQL));
    await expect(layer(page)).toHaveCount(1, { timeout: 30_000 });
    expect(s.requests.at(-1)).toEqual(hashes('logql', LOGQL));
    await axeClean(page);
  });

  // #856: another kind of chart, the same alert at the same time.
  test('bars', async ({ page }) => {
    const s: Served = { fail: false, requests: [] };
    await serve(page, s);
    await page.goto(metricsUrl(T));
    await expect(layer(page)).toHaveCount(1, { timeout: 30_000 });
    await page.getByRole('button', { name: /^Kind of chart: / }).click();
    await page.getByRole('menuitemradio', { name: 'Bars' }).click();
    await expect(frame(page).locator('canvas').first()).toHaveAttribute('aria-label', /bar chart/);
    await expect(page.locator('[data-alert-mark="onset"]')).toHaveCount(2);
    await expect(badge(page)).toHaveText(/○ Normal/);
    const b = await plotBox(page);
    const onsets = await page
      .locator('[data-alert-mark="onset"]')
      .evaluateAll((els) => els.map((e) => Number(e.getAttribute('x'))));
    [H(12, 10), H(12, 35)].forEach((t, k) => {
      const x = b.x + ((t - FROM) / (TO - FROM)) * b.w;
      expect(Math.abs((onsets[k] ?? 0) - x)).toBeLessThanOrEqual(1);
    });
    await expect(page.locator('[data-alert-line]')).toHaveCount(1);
    for (const theme of ['dark', 'light'] as const) {
      await page.evaluate((t) => {
        document.documentElement.dataset['theme'] = t;
      }, theme);
      await axeClean(page);
    }
  });
});

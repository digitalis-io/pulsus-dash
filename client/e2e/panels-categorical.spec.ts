/**
 * Board bar charts against the PulsusDB fake through the http-mode BFF (plan #173 Part 3b §5; T22
 * §10.3): the coverage meter and its Narrow, fixed bounds through a reload, the board filter a click
 * toggles (interim: no panel query reads `f=` until #193), the Inspector on a bar, the listbox keys
 * and the baseline ghost, the selection across panels (and with a line panel's legend), and the
 * table view. The boards are created through the boards API on the 2026-01-01 00:00–01:00 window
 * of the `bars-*` transcripts. "Bar i" is band i of `data-plot` in draw order; a probe reads the
 * canvas pixel at the band centre, at 25 % of the bar's length.
 */
import { readFile } from 'node:fs/promises';
import { expect, test, type Locator, type Page, type Request } from '@playwright/test';
import { settleColours } from '../src/vis/settleColours.ts';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard, type PanelInput } from './boardApi.ts';
import { fakeRequests, sec } from './fake.ts';
import { plotOf, type Plot } from './helpers.ts';
import { statHead } from '../src/engine/canvas2d/layout.ts';
import { size } from '../src/styles/tokens.ts';

const FROM = Date.UTC(2026, 0, 1);
const TO = FROM + 3_600_000;
const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();

const boardUrl = (uid: string, extra = ''): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(iso(FROM))}&to=${encodeURIComponent(iso(TO))}&refresh=off${extra}`;

/** `bars_by_version`'s values by name (T22 §10.2). */
const VALUES: Readonly<Record<string, number>> = {
  '2.29': 40,
  '2.30': 7,
  '2.31': 120,
  '2.32': 3,
  '2.33': 15,
};
const BY_VALUE = ['2.31', '2.29', '2.33', '2.30', '2.32'];

const bar = (
  id: string,
  title: string,
  text: string,
  grid: PanelInput['grid'],
  options?: Record<string, unknown>,
): PanelInput => ({
  id,
  title,
  text,
  grid,
  vis: options === undefined ? { kind: 'barchart' } : { kind: 'barchart', options },
});

const pie = (
  id: string,
  title: string,
  text: string,
  grid: PanelInput['grid'],
  options?: Record<string, unknown>,
): PanelInput => ({
  id,
  title,
  text,
  grid,
  vis: options === undefined ? { kind: 'pie' } : { kind: 'pie', options },
});

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

const frameIn = (p: Locator): Locator => p.locator('[data-chart-frame]').first();

const stat = (
  id: string,
  title: string,
  text: string,
  grid: PanelInput['grid'],
  vis: Record<string, unknown> = {},
): PanelInput => ({ id, title, text, grid, vis: { kind: 'stat', ...vis } });

/** The panel is a drawn stat. */
async function statDrawn(p: Locator): Promise<void> {
  await expect(p).toHaveAttribute('data-panel-vis', 'stat');
  await expect(frameIn(p)).toHaveAttribute('data-frame-ready', 'true');
}
const listIn = (p: Locator): Locator => p.getByRole('listbox');

/** The panel is a drawn bar chart. */
async function drawn(p: Locator): Promise<void> {
  await expect(p).toHaveAttribute('data-panel-vis', 'barchart');
  await expect(frameIn(p)).toHaveAttribute('data-frame-ready', 'true');
}

/** The names of the listbox options, in draw order. */
async function names(p: Locator): Promise<string[]> {
  const texts = await listIn(p).getByRole('option').allTextContents();
  return texts.map((s) => s.slice(0, s.lastIndexOf(': ')));
}

async function valueAxis(p: Locator): Promise<{ min: number; max: number; mode: string }> {
  const raw = (await frameIn(p).getAttribute('data-value-axis')) ?? '';
  const [min = '0', max = '0', mode = ''] = raw.split(',');
  return { min: Number(min), max: Number(max), mode };
}

interface Geometry {
  readonly plot: Plot;
  readonly box: { x: number; y: number };
  readonly n: number;
  readonly min: number;
  readonly max: number;
}

async function geometry(p: Locator): Promise<Geometry> {
  const f = frameIn(p);
  const plot = await plotOf(f);
  const box = await f.boundingBox();
  if (box === null) throw new Error('no frame box');
  const n = await listIn(p).getByRole('option').count();
  const { min, max } = await valueAxis(p);
  return { plot, box, n, min, max };
}

/** The x of value `v` (horizontal bars), relative to the frame. */
const xOf = (g: Geometry, v: number): number =>
  g.plot.x + (g.plot.width * (v - g.min)) / (g.max - g.min);
/** The centre of band `i`, relative to the frame. */
const bandY = (g: Geometry, i: number): number => g.plot.y + ((i + 0.5) * g.plot.height) / g.n;

/** The probe point of bar `i` of value `v`, relative to the frame. */
const probeAt = (g: Geometry, i: number, v: number) => ({ x: xOf(g, 0.25 * v), y: bandY(g, i) });

type RGB = readonly [number, number, number];

/** The canvas pixel at frame point (x, y). */
async function pixel(p: Locator, x: number, y: number): Promise<RGB> {
  const canvas = frameIn(p).locator('canvas').first();
  return canvas.evaluate(
    (c: HTMLCanvasElement, at) => {
      const host = c.closest('[data-chart-frame]');
      const hb = host?.getBoundingClientRect();
      const cb = c.getBoundingClientRect();
      const dpr = c.width / cb.width;
      const ctx = c.getContext('2d');
      if (ctx === null || hb === undefined) return [-1, -1, -1] as const;
      const px = Math.floor((hb.left + at.x - cb.left) * dpr);
      const py = Math.floor((hb.top + at.y - cb.top) * dpr);
      const d = ctx.getImageData(px, py, 1, 1).data;
      return [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0] as const;
    },
    { x, y },
  );
}

/** Every bar's probe, in draw order (values by name). */
async function probes(p: Locator, values: Readonly<Record<string, number>>): Promise<RGB[]> {
  const g = await geometry(p);
  const ns = await names(p);
  const out: RGB[] = [];
  for (const [i, name] of ns.entries()) {
    const at = probeAt(g, i, values[name] ?? 0);
    out.push(await pixel(p, at.x, at.y));
  }
  return out;
}

/**
 * The bar fill's alpha at a bar's base: `BASE_ALPHA` of `src/engine/canvas2d/barFill.ts`, which
 * the spec cannot import (its palette import reaches the CSS modules).
 */
const BASE_ALPHA = 0.7;

const near = (a: RGB, b: RGB, tol = 2): boolean =>
  a.every((v, i) => Math.abs(v - (b[i] ?? 0)) <= tol);

/**
 * Every bar's probe once the bars have landed. A bar grows in from the baseline on its first paint
 * and on new data (#318), also when the table view hands the panel back to the chart, so a probe
 * taken at `data-frame-ready` can read a bar mid-grow: two reads 150 ms apart must agree.
 */
async function landed(p: Locator, values: Readonly<Record<string, number>>): Promise<RGB[]> {
  let last = '';
  let out: RGB[] = [];
  await expect
    .poll(
      async () => {
        out = await probes(p, values);
        const key = JSON.stringify(out);
        const same = key === last;
        last = key;
        return same;
      },
      { intervals: [150] },
    )
    .toBe(true);
  return out;
}

/**
 * `c` is `colour` as the bar fill shades it (#318): a gradient from the full colour at the value
 * end to `BASE_ALPHA` at the base, over the plot background `bg`. True when `c` is `colour` at
 * some alpha in [BASE_ALPHA, 1] over `bg`, within `tol` per channel; the alpha at a probe depends
 * on where along the bar its device pixel falls.
 */
function shadeOf(c: RGB, colour: RGB, bg: RGB, tol = 2): boolean {
  const d = colour.map((v, i) => v - (bg[i] ?? 0));
  const e = c.map((v, i) => v - (bg[i] ?? 0));
  const dd = d.reduce((sum, v) => sum + v * v, 0);
  if (dd === 0) return near(c, bg, tol);
  const alpha = d.reduce((sum, v, i) => sum + v * (e[i] ?? 0), 0) / dd;
  if (alpha < BASE_ALPHA - 0.02 || alpha > 1.02) return false;
  const mixed = bg.map((v, i) => v + alpha * (d[i] ?? 0));
  return near(c, [mixed[0] ?? 0, mixed[1] ?? 0, mixed[2] ?? 0], tol);
}

/** A CSS colour token's RGB (`#rrggbb`). */
async function token(page: Page, name: string): Promise<RGB> {
  const hex = await page.evaluate(
    (n) => getComputedStyle(document.documentElement).getPropertyValue(`--${n}`).trim(),
    name,
  );
  const v = Number.parseInt(hex.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

async function clickBar(page: Page, p: Locator, i: number, v: number): Promise<void> {
  const g = await geometry(p);
  const at = probeAt(g, i, v);
  await page.mouse.click(g.box.x + at.x, g.box.y + at.y);
}

async function hoverBar(page: Page, p: Locator, i: number, v: number): Promise<void> {
  const g = await geometry(p);
  const at = probeAt(g, i, v);
  await page.mouse.move(g.box.x + at.x, g.box.y + at.y);
}

const tooltip = (p: Locator): Locator => p.locator('[data-mark-tooltip]:not([hidden])');
const inspector = (page: Page): Locator => page.locator('[data-inspector]:not([data-closing])');
const filtersOf = (page: Page): string[] => new URL(page.url()).searchParams.getAll('f');

/** The page's BFF range requests (each one is one fake request), with their JSON bodies. */
function rangeRequests(page: Page): { from: number; to: number; query: string }[] {
  const seen: { from: number; to: number; query: string }[] = [];
  page.on('request', (r: Request) => {
    if (!r.url().includes('/api/dash/v1/query/promql/range')) return;
    const b = r.postDataJSON() as { from: number; to: number; query: string };
    seen.push({ from: b.from, to: b.to, query: b.query });
  });
  return seen;
}

/** Tabs from the page start until `target` has focus (at most 80 presses). */
async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let i = 0; i < 80; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  await expect(target).toBeFocused();
}

/** The active option's text of the panel's listbox. */
async function activeOption(p: Locator): Promise<string> {
  const list = listIn(p);
  const id = await list.getAttribute('aria-activedescendant');
  if (id === null) return '';
  return (await list.locator(`[id="${id}"]`).textContent()) ?? '';
}

test.describe('panels-categorical (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 1100 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('e2e:categorical-coverage', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `bars coverage ${info.project.name} ${crypto.randomUUID()}`, [
      bar('p-1', 'Complete', 'bars_by_version', [0, 0, 4, 8]),
      bar('p-2', 'Warned', 'bars_warn', [4, 0, 4, 8]),
      bar('p-3', 'Truncated', 'bars_trunc', [8, 0, 4, 8]),
    ]);
    await page.goto(boardUrl(uid));
    for (const t of ['Complete', 'Warned', 'Truncated']) await drawn(panel(page, t));
    const meter = (t: string): Locator => panel(page, t).locator('[data-coverage-meter]');
    // A complete result has no meter: it only speaks when something is missing.
    await expect(meter('Complete')).toHaveCount(0);
    await expect(meter('Warned')).toContainText('limited (1 warning)');
    await meter('Warned').getByRole('button').click();
    await expect(page.getByRole('dialog').getByText('series limit reached')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(meter('Truncated')).toContainText(/^truncated/);
    await meter('Truncated').getByRole('button').click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /^Narrow/ })
      .click();
    await expect(page).toHaveURL(/\/t\/demo\/explore\/metrics\?/);
    const s = new URL(page.url()).searchParams;
    expect(s.get('q')).toBe('bars_trunc');
    expect(s.get('vis')).toBe('barchart');
  });

  test('e2e:bars-bounds', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `bars bounds ${info.project.name} ${crypto.randomUUID()}`, [
      bar('p-1', 'Both', 'bars_by_version', [0, 0, 4, 8], { min: 0, max: 500 }),
      bar('p-2', 'Max', 'bars_by_version', [4, 0, 4, 8], { max: 500 }),
      bar('p-3', 'Min', 'bars_by_version', [8, 0, 4, 8], { min: 500 }),
    ]);
    const check = async (): Promise<void> => {
      for (const t of ['Both', 'Max', 'Min']) await drawn(panel(page, t));
      await expect(frameIn(panel(page, 'Both'))).toHaveAttribute('data-value-axis', '0,500,manual');
      await expect(frameIn(panel(page, 'Max'))).toHaveAttribute('data-value-axis', '0,500,manual');
      await expect(frameIn(panel(page, 'Min'))).toHaveAttribute(
        'data-value-axis',
        '500,620,manual',
      );
      await expect(panel(page, 'Min').locator('[data-coverage-meter]')).toContainText(
        '5 values outside the fixed range',
      );
    };
    await page.goto(boardUrl(uid));
    await check();
    await page.reload();
    await check();
  });

  test('e2e:bars-filter', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `bars filter ${info.project.name} ${crypto.randomUUID()}`, [
      bar('p-1', 'Versions', 'bars_by_version', [0, 0, 6, 10]),
    ]);
    const sent = rangeRequests(page);
    await page.goto(boardUrl(uid));
    const p = panel(page, 'Versions');
    await drawn(p);
    expect(await names(p)).toEqual(BY_VALUE);
    const before = sent.filter((r) => r.query === 'bars_by_version').length;
    await clickBar(page, p, 0, 120);
    await expect.poll(() => filtersOf(page)).toEqual(['version=2.31']);
    await expect(page.getByRole('button', { name: 'Filter version: 2.31' })).toBeVisible();
    // Interim (T22-007, #193): no panel query reads `f=`, so nothing runs again.
    await page.waitForTimeout(500);
    expect(sent.filter((r) => r.query === 'bars_by_version')).toHaveLength(before);
    await clickBar(page, p, 0, 120);
    await expect.poll(() => filtersOf(page)).toEqual([]);

    await page.goto(boardUrl(uid, '&f=version%3D2.30'));
    await drawn(panel(page, 'Versions'));
    await clickBar(page, panel(page, 'Versions'), 0, 120);
    await expect.poll(() => filtersOf(page)).toEqual(['version=2.31']);
  });

  test('e2e:bars-inspect', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `bars inspect ${info.project.name} ${crypto.randomUUID()}`, [
      bar('p-1', 'Versions', 'bars_by_version', [0, 0, 6, 10]),
    ]);
    await page.goto(boardUrl(uid));
    const p = panel(page, 'Versions');
    await drawn(p);
    await clickBar(page, p, 0, 120);
    const aside = inspector(page);
    // The heading is the origin's title (T25 §4.2); the bar is its value and labels.
    await expect(aside.getByRole('heading', { level: 2 })).toHaveText('Versions');
    await expect(aside.locator('[data-inspector-value]')).toHaveText('120');
    await expect(aside.locator('[data-section="labels"]')).toContainText('version');
    await expect(aside.locator('[data-section="labels"]')).toContainText('2.31');
    const href = (await aside.locator('a[data-pivot="explore"]').getAttribute('href')) ?? '';
    const s = new URL(href, 'http://x').searchParams;
    expect(s.get('q')).toBe('bars_by_version');
    expect(s.get('vis')).toBe('barchart');
    // T22 §4.3: the label pair is T25's Label filter chip, Explore with f=version=2.31 (#193).
    const chip = aside.locator('a[data-pivot="labelFilter"]');
    await expect(chip).toHaveCount(1);
    await expect(chip).toContainText('version=2.31');
    const f = new URL((await chip.getAttribute('href')) ?? '', 'http://x').searchParams;
    expect(f.getAll('f')).toEqual(['version=2.31']);
    expect(f.get('q')).toBe('bars_by_version');
  });

  // The ghost probe needs a whole device pixel of a 1 CSS px stroke at a fractional x: 2× scale.
  test.describe('at 2× scale', () => {
    test.use({ deviceScaleFactor: 2 });
    test('e2e:categorical-interactions', async ({ page, request }, info) => {
      test.setTimeout(180_000);
      uid = await createBoard(request, `bars keys ${info.project.name} ${crypto.randomUUID()}`, [
        bar('p-1', 'P1', 'bars_by_version', [0, 0, 6, 10]),
        bar('p-2', 'P2', 'bars_by_version', [6, 0, 6, 10]),
        {
          id: 'p-3',
          title: 'L',
          text: 'bars_by_version',
          grid: [0, 10, 12, 8],
          vis: { kind: 'line' },
        },
      ]);
      const sent = rangeRequests(page);
      await page.goto(boardUrl(uid));
      const p1 = panel(page, 'P1');
      const p2 = panel(page, 'P2');
      await drawn(p1);
      await drawn(p2);
      // The keys by name: P2's table rows.
      await listIn(p2).focus();
      await page.keyboard.press('Shift+T');
      await expect(p2.locator('[data-row-key]')).toHaveCount(5);
      const keyOf: Record<string, string> = {};
      for (const r of await p2.locator('[data-row-key]').all()) {
        const name = (await r.locator('[role="gridcell"]').first().textContent())?.trim() ?? '';
        keyOf[name] = (await r.getAttribute('data-row-key')) ?? '';
      }
      await page.keyboard.press('Shift+T');
      await expect(frameIn(p2)).toHaveAttribute('data-frame-ready', 'true');
      const load2 = await landed(p2, VALUES);

      await tabTo(page, listIn(p1));
      await expect.poll(() => activeOption(p1)).toBe('2.31: 120');
      await expect(tooltip(p1)).toContainText('2.31');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowRight');
      await expect.poll(() => activeOption(p1)).toBe('2.33: 15');
      await page.keyboard.press('Home');
      await expect.poll(() => activeOption(p1)).toBe('2.31: 120');
      await page.keyboard.press('End');
      await expect.poll(() => activeOption(p1)).toBe('2.32: 3');
      await page.keyboard.press('Home');
      await page.keyboard.press('Shift+ArrowRight');
      await page.keyboard.press('Shift+ArrowRight');
      // The brush selects 2.31, 2.29 and 2.33 in draw order; P2 keeps them and dims the others.
      const want = ['2.31', '2.29', '2.33'].map((n) => keyOf[n] ?? n).join(',');
      await expect(frameIn(p2)).toHaveAttribute('data-selection-keys', want);
      await page.mouse.move(0, 0);
      const brushed = await probes(p2, VALUES);
      for (const i of [0, 1, 2]) {
        expect(near(brushed[i] ?? [0, 0, 0], load2[i] ?? [0, 0, 0]), `bar ${String(i)}`).toBe(true);
      }
      for (const i of [3, 4]) {
        expect(near(brushed[i] ?? [0, 0, 0], load2[i] ?? [0, 0, 0]), `bar ${String(i)}`).toBe(
          false,
        );
      }
      await page.keyboard.press('Escape');
      await expect(frameIn(p2)).toHaveAttribute('data-selection-keys', '');
      await expect
        .poll(async () => (await probes(p2, VALUES)).every((c, i) => near(c, load2[i] ?? c)))
        .toBe(true);

      await page.keyboard.press('Home');
      await page.keyboard.press('Enter');
      await expect.poll(() => filtersOf(page)).toEqual(['version=2.31']);
      await expect(inspector(page).locator('[data-inspector-value]')).toHaveText('120');

      await hoverBar(page, p1, 0, 120);
      await expect(tooltip(p1)).toContainText('Values are reduced over');

      // By keyboard: the open 720 px Inspector (#317) floats over the panel's menu button.
      await p1.getByRole('button', { name: 'Panel menu: P1' }).focus();
      await page.keyboard.press('Enter');
      await page.getByRole('menuitem', { name: 'Show baseline ghost' }).focus();
      await page.keyboard.press('Enter');
      await expect
        .poll(() => sent.filter((r) => r.from === FROM - DAY && r.to === TO - DAY).length)
        .toBe(1);
      expect(
        (await fakeRequests(request, { transcript: 'bars-by-version-base' })).some(
          (r) => r.start === sec(FROM - DAY),
        ),
      ).toBe(true);
      await expect(frameIn(p1)).toHaveAttribute('data-frame-ready', 'true');
      const g = await geometry(p1);
      const muted = await token(page, 'text-muted');
      const x60 = xOf(g, 60);
      const band = g.plot.height / g.n;
      let found = false;
      // At 2× a 1 CSS px stroke always covers one device pixel whole: half-pixel steps reach it.
      for (let dy = -band * 0.3; dy <= band * 0.3 && !found; dy += 0.5) {
        for (let dx = -2; dx <= 2 && !found; dx += 0.5) {
          found = near(await pixel(p1, x60 + dx, bandY(g, 0) + dy), muted);
        }
      }
      expect(found).toBe(true);
      await hoverBar(page, p1, 0, 120);
      await expect(tooltip(p1)).toContainText('baseline 60');
    });
  });

  test('e2e:selection-empty', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `bars select ${info.project.name} ${crypto.randomUUID()}`, [
      bar('p-1', 'P1', 'bars_by_version', [0, 0, 6, 10]),
      bar('p-2', 'P2', 'bars_by_version', [6, 0, 6, 10]),
    ]);
    await page.goto(boardUrl(uid));
    const p1 = panel(page, 'P1');
    const p2 = panel(page, 'P2');
    await drawn(p1);
    await drawn(p2);
    // The keys from P2's table rows, in draw order.
    await listIn(p2).focus();
    await page.keyboard.press('Shift+T');
    const rows = p2.locator('[data-row-key]');
    await expect(rows).toHaveCount(5);
    const keys: Record<string, string> = {};
    for (const r of await rows.all()) {
      const name = (await r.locator('[role="gridcell"]').first().textContent())?.trim() ?? '';
      keys[name] = (await r.getAttribute('data-row-key')) ?? '';
    }
    await page.keyboard.press('Shift+T');
    await expect(frameIn(p2)).toHaveAttribute('data-frame-ready', 'true');
    const load = await landed(p2, VALUES);
    const bg = await token(page, 'surface-1');
    const settled = settleColours(
      Object.entries(keys).map(([version, key]) => ({ key, labels: { version } })),
    );
    for (const [i, name] of BY_VALUE.entries()) {
      const at = settled.get(keys[name] ?? '') ?? NaN;
      const want = await token(page, `series-${String(1 + at)}`);
      expect(shadeOf(load[i] ?? [0, 0, 0], want, bg), name).toBe(true);
    }
    // A pointer brush over P1's bars 0–1.
    const g = await geometry(p1);
    const x = g.box.x + xOf(g, 10);
    await page.mouse.move(x, g.box.y + bandY(g, 0));
    await page.mouse.down();
    await page.mouse.move(x, g.box.y + bandY(g, 1), { steps: 8 });
    await page.mouse.up();
    await expect
      .poll(async () => (await frameIn(p2).getAttribute('data-selection-keys'))?.split(',').length)
      .toBe(2);
    await page.mouse.move(0, 0);
    const brushed = await probes(p2, VALUES);
    for (const i of [0, 1])
      expect(near(brushed[i] ?? [0, 0, 0], load[i] ?? [0, 0, 0]), `bar ${String(i)}`).toBe(true);
    for (const i of [2, 3, 4])
      expect(near(brushed[i] ?? [0, 0, 0], load[i] ?? [0, 0, 0]), `bar ${String(i)}`).toBe(false);
    await page.keyboard.press('Escape');
    await expect(frameIn(p2)).toHaveAttribute('data-selection-keys', '');
    await expect
      .poll(async () => (await probes(p2, VALUES)).every((c, i) => near(c, load[i] ?? c)))
      .toBe(true);
  });

  test('e2e:selection-keys', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `bars keys2 ${info.project.name} ${crypto.randomUUID()}`, [
      bar('p-1', 'P1', 'bars_keys', [0, 0, 6, 10], { categoryBy: 'version' }),
      { id: 'p-2', title: 'P2', text: 'bars_keys', grid: [6, 0, 6, 10], vis: { kind: 'line' } },
    ]);
    await page.goto(boardUrl(uid));
    const p1 = panel(page, 'P1');
    const p2 = panel(page, 'P2');
    await drawn(p1);
    await expect(frameIn(p2)).toHaveAttribute('data-frame-ready', 'true');
    const A = '2.31 · region="eu"';
    const B = '2.31 · region="us"';
    expect(await names(p1)).toEqual([B, A]);
    const values = { [A]: 50, [B]: 70 };
    // The keys: P1's table rows.
    await listIn(p1).focus();
    await page.keyboard.press('Shift+T');
    const keyOf = async (name: string): Promise<string> =>
      (await p1.locator('[data-row-key]').filter({ hasText: name }).getAttribute('data-row-key')) ??
      '';
    const aKey = await keyOf(A);
    const bKey = await keyOf(B);
    await page.keyboard.press('Shift+T');
    await expect(frameIn(p1)).toHaveAttribute('data-frame-ready', 'true');
    const load = await landed(p1, values);

    await clickBar(page, p1, 1, 50);
    await expect(frameIn(p1)).toHaveAttribute('data-selection-keys', aKey);
    await page.mouse.move(0, 0);
    // Polled: the bars ease to their selection state (#318).
    await expect
      .poll(async () => near((await probes(p1, values))[0] ?? [0, 0, 0], load[0] ?? [0, 0, 0]))
      .toBe(false);

    // By keyboard: the open 720 px Inspector (#317) floats over P2.
    await p2.getByRole('button', { name: /^Select .*region="us"/ }).focus();
    await page.keyboard.press('Enter');
    await expect(frameIn(p1)).toHaveAttribute('data-selection-keys', bKey);
    await expect
      .poll(async () => {
        const now = await probes(p1, values);
        return [
          near(now[1] ?? [0, 0, 0], load[1] ?? [0, 0, 0]),
          near(now[0] ?? [0, 0, 0], load[0] ?? [0, 0, 0]),
        ];
      })
      .toEqual([false, true]);

    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await clickBar(page, p1, 1, 50);
    await expect(inspector(page).locator('[data-section="details"]')).toContainText(aKey);
    await listIn(p1).focus();
    await page.keyboard.press('Shift+T');
    await expect(p1.locator(`[data-row-key="${aKey}"]`)).toHaveCount(1);
  });

  test('e2e:categorical-table-view', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `bars table ${info.project.name} ${crypto.randomUUID()}`, [
      bar('p-1', 'Many', 'bars_many', [0, 0, 12, 13]),
    ]);
    await page.goto(boardUrl(uid));
    const p = panel(page, 'Many');
    await drawn(p);
    const plot = await plotOf(frameIn(p));
    // 13 rows of 40 px with 12 px gaps, under a 36 px header (#282 Part 2a).
    expect(plot.height).toBeGreaterThanOrEqual(544);
    expect(plot.height).toBeLessThan(558);
    await expect(p.locator('[data-coverage-meter]')).toHaveText('showing 39 of 250; kept min, max');
    await listIn(p).focus();
    await page.keyboard.press('Shift+T');
    const grid = p.getByRole('grid', { name: 'Many' });
    await expect(grid).toBeFocused();
    await expect(p.getByText('250 rows · 39 drawn')).toBeVisible();
    await page.keyboard.press('End');
    await expect(grid.locator('[aria-rowindex="251"]')).toHaveCount(1);
    const download = page.waitForEvent('download');
    await p.getByRole('button', { name: 'Export CSV' }).click();
    const file = await (await download).path();
    const csv = (await readFile(file, 'utf8')).trim().split(/\r?\n/);
    expect(csv[0]).toBe('name,value,baseline,state,drawn,shown as');
    expect(csv).toHaveLength(251);
    expect(csv.slice(1).filter((l) => l.split(',')[4] === 'no')).toHaveLength(250 - 39);
    const one = csv.slice(1).find((l) => l.startsWith('1,'));
    expect(one?.split(',')[1]).toBe('');
  });

  test('e2e:pie-guard', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `pie guard ${info.project.name} ${crypto.randomUUID()}`, [
      pie('p-1', 'Nine', 'pie_nine', [0, 0, 6, 10]),
      pie('p-2', 'Negative', 'pie_negative', [6, 0, 6, 10]),
    ]);
    await page.goto(boardUrl(uid));
    const nine = panel(page, 'Nine');
    const neg = panel(page, 'Negative');
    // T22-009: both pies are planned as bar charts, each with its notice.
    await drawn(nine);
    await drawn(neg);
    expect(await names(nine)).toEqual([
      '2.21',
      '2.22',
      '2.23',
      '2.24',
      '2.25',
      '2.26',
      '2.27',
      '2.28',
      '2.29',
    ]);
    await expect(nine.locator('[data-pie-notice]')).toHaveText('9 parts: shown as bars');
    await expect(neg.locator('[data-pie-notice]')).toHaveText(
      'Negative or missing parts: shown as bars',
    );
  });

  test('e2e:pie-table-view', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `pie table ${info.project.name} ${crypto.randomUUID()}`, [
      // A short panel: a pie of about 40 px radius, where the four thin parts are under 6 px (a
      // complete result has no meter, so the pie takes the whole body).
      pie('p-1', 'Small', 'pie_small', [0, 0, 6, 3]),
    ]);
    await page.goto(boardUrl(uid));
    const p = panel(page, 'Small');
    await expect(p).toHaveAttribute('data-panel-vis', 'pie');
    await expect(frameIn(p)).toHaveAttribute('data-frame-ready', 'true');
    await listIn(p).focus();
    await page.keyboard.press('Shift+T');
    const grid = p.getByRole('grid', { name: 'Small' });
    await expect(grid).toBeFocused();
    await expect(grid.getByRole('columnheader', { name: 'shown as' })).toBeVisible();
    // The fit follows the panel's settled size: wait for it rather than read a first layout.
    await expect(p.locator('[data-row-key]').filter({ hasText: 'other (4)' })).toHaveCount(4);
    const shownAs: Record<string, string> = {};
    for (const r of await p.locator('[data-row-key]').all()) {
      const cells = await r.locator('[role="gridcell"]').allTextContents();
      shownAs[(cells[0] ?? '').trim()] = (cells.at(-1) ?? '').trim();
    }
    expect(shownAs).toEqual({
      '2.36': '2.36',
      '2.37': '2.37',
      '2.38': 'other (4)',
      '2.39': 'other (4)',
      '2.40': 'other (4)',
      '2.41': 'other (4)',
    });
    const download = page.waitForEvent('download');
    await p.getByRole('button', { name: 'Export CSV' }).click();
    const file = await (await download).path();
    const csv = (await readFile(file, 'utf8')).trim().split(/\r?\n/);
    expect(csv[0]).toBe('name,value,percent,state,drawn,shown as');
    expect(csv).toHaveLength(7);
    expect(csv.slice(1).filter((l) => l.endsWith(',other (4)'))).toHaveLength(4);
  });

  test('e2e:stat-bounds', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    // Shaped like the import of a stat with min and max (T22 §4.5): `options.min`/`max`.
    uid = await createBoard(request, `stat bounds ${info.project.name} ${crypto.randomUUID()}`, [
      stat('p-1', 'Both', 'stat_bounds', [0, 0, 6, 8], { options: { min: 0, max: 200 } }),
      stat('p-2', 'Min', 'stat_bounds', [6, 0, 6, 8], { options: { min: 300 } }),
    ]);
    const check = async (): Promise<void> => {
      for (const t of ['Both', 'Min']) await statDrawn(panel(page, t));
      await expect(frameIn(panel(page, 'Both'))).toHaveAttribute('data-value-axis', '0,200,manual');
      await expect(frameIn(panel(page, 'Min'))).toHaveAttribute(
        'data-value-axis',
        '300,350,manual',
      );
      await expect(panel(page, 'Min').locator('[data-coverage-meter]')).toContainText(
        '3 values outside the fixed range',
      );
    };
    await page.goto(boardUrl(uid));
    await check();
    await page.reload();
    await check();
    // The 100 sample (mid-window) sits half way down the sparkline's value band, ±1 px.
    const p = panel(page, 'Both');
    const plot = await plotOf(frameIn(p));
    const x = Math.round(plot.x + plot.width / 2);
    const head = statHead(plot.height);
    const want = (head + size['chart-line'] + head + 0.75 * (plot.height - head)) / 2;
    // The line is the brightest thing in the column, over the area and the tile's wash.
    let [at, peak] = [-1, -1];
    for (let y = head; y < plot.height; y++) {
      const light = (await pixel(p, x, y)).slice(0, 3).reduce((a, b) => a + b, 0);
      if (light > peak) [at, peak] = [y, light];
    }
    expect(Math.abs(at + 0.5 - want)).toBeLessThanOrEqual(1.5);
  });

  test('e2e:board-stat-delta', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `stat delta ${info.project.name} ${crypto.randomUUID()}`, [
      stat('p-1', 'Rate', 'stat_rate', [0, 0, 6, 8], {
        unit: { id: 'perSecond' },
        options: { baselineOffset: '1d' },
      }),
      stat('p-2', 'No base', 'stat_nobase', [6, 0, 6, 8], {
        unit: { id: 'perSecond' },
        options: { baselineOffset: '1d' },
      }),
    ]);
    const sent = rangeRequests(page);
    await page.goto(boardUrl(uid));
    const rate = panel(page, 'Rate');
    const none = panel(page, 'No base');
    await statDrawn(rate);
    await statDrawn(none);
    // The shifted window runs once per panel.
    await expect
      .poll(() => sent.filter((r) => r.from === FROM - DAY && r.to === TO - DAY).length)
      .toBe(2);
    const tile = rate.locator('[data-stat-tile]');
    await expect(tile).toHaveCount(1);
    await expect(tile).toHaveAttribute('data-delta', '▲ 20 %');
    await tile.hover();
    await expect(rate.locator('[data-stat-tooltip]:not([hidden])')).toContainText('100 /s 1 d ago');
    // A failed baseline keeps the value and hides the delta, with the note.
    const other = none.locator('[data-stat-tile]');
    // One tile keeps the single stat's inspect button (#192); its value is on the tile.
    await expect(other).toHaveAccessibleName('Inspect No base');
    await expect(other).toHaveAttribute('data-value', '120 /s');
    await expect(other).not.toHaveAttribute('data-delta', /./);
    await expect(none.locator('[data-stat-notice]')).toContainText(
      'Baseline unavailable: the shifted query failed.',
    );
    // A tile click opens the Inspector on its value.
    await tile.click();
    await expect(inspector(page).locator('[data-inspector-value]')).toContainText('120');
  });

  test('e2e:board-stat-delta a slow comparison (#828)', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `stat slow ${info.project.name} ${crypto.randomUUID()}`, [
      stat('p-1', 'Rate', 'stat_rate', [0, 0, 6, 8], {
        unit: { id: 'perSecond' },
        options: { baselineOffset: '1d' },
      }),
    ]);
    // The shifted request waits here until the test lets it go.
    let land: () => void = () => undefined;
    const landed = new Promise<void>((done) => {
      land = done;
    });
    await page.route('**/api/dash/v1/query/**', async (r) => {
      const { from } = JSON.parse(r.request().postData() ?? '{}') as { from?: number };
      if (from === FROM - DAY) await landed;
      await r.continue();
    });
    await page.goto(boardUrl(uid));
    const rate = panel(page, 'Rate');
    await statDrawn(rate);
    const tile = rate.locator('[data-stat-tile]');
    await expect(tile).toHaveAttribute('data-value', '120 /s');
    await expect(tile).not.toHaveAttribute('data-delta', /./);
    await expect(rate.locator('[data-stat-notice]')).toHaveCount(0);
    await tile.hover();
    const tip = rate.locator('[data-stat-tooltip]:not([hidden])');
    await expect(tip).toContainText('Comparing with 1 d ago…');
    const before = await tile.boundingBox();
    land();
    await expect(tile).toHaveAttribute('data-delta', '▲ 20 %');
    await expect(tip).toContainText('100 /s 1 d ago');
    await expect(tile).toHaveAttribute('data-value', '120 /s');
    expect(await tile.boundingBox()).toEqual(before);
  });

  test('e2e:stat-grid', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `stat grid ${info.project.name} ${crypto.randomUUID()}`, [
      stat('p-1', 'Versions', 'bars_by_version', [0, 0, 8, 10], {
        thresholds: {
          direction: 'above',
          steps: [
            { value: 30, state: 'watch', label: '' },
            { value: 100, state: 'failing', label: '' },
          ],
        },
      }),
    ]);
    await page.goto(boardUrl(uid));
    const p = panel(page, 'Versions');
    await statDrawn(p);
    const tiles = p.locator('[data-stat-tile]');
    await expect(tiles).toHaveCount(5);
    // Sorted by value, each tile named; the failing one first, and the notice says why.
    await expect(tiles.first()).toHaveAccessibleName('2.31: 120, Failing');
    await expect(p.locator('[data-stat-notice]')).toContainText('5 series: shown as a grid');
    // The tiles are one tab stop; arrows move through them in reading order.
    await tiles.first().focus();
    await page.keyboard.press('ArrowRight');
    await expect(tiles.nth(1)).toBeFocused();
    await page.keyboard.press('End');
    await expect(tiles.nth(4)).toBeFocused();
    await page.keyboard.press('Home');
    await expect(tiles.first()).toBeFocused();
    await page.keyboard.press('Enter');
    // The failing tile's value, after its state glyph.
    await expect(inspector(page).locator('[data-inspector-value]')).toContainText('120');
  });
});

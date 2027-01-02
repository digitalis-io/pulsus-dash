/**
 * e2e:panel-tooltip (#583, T27-016, VIZ-057, VIZ-149): a line panel's tooltip mode and sort.
 *
 * On a board (Canvas 2D, against the PulsusDB fake through the http-mode BFF), five panels on the
 * `tooltip-three` transcript (a = 10, b = 30, c = 20 by host): the default lists the rows highest
 * first, `asc` lowest first, `none` in the legend's order; `single` shows the hovered line's row,
 * else the row nearest the pointer; `hidden` shows no card while the time pill and the keyboard's
 * value text stay, the keyboard stepping the rows in the sort order; the editor's Tooltip group
 * stores Mode and Sort by keyboard.
 *
 * In the engine projects, the 3D gallery's `line-multi` (`&tooltip=`): the single card is the
 * `all` card's first row at the plot's top edge; with a right-axis series first (`&rightFirst=1`)
 * the time pill, the rows, the single row and the click's selection are Canvas 2D's.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard, type PanelInput } from './boardApi.ts';
import { TIERS, leg, liveCanvas, tierOf } from './engine.ts';
import { open } from './helpers.ts';
import { SET_3D, chart } from './view3d.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';
/** The transcript's middle sample of each series. */
const MIDDLE = Date.parse('2026-01-01T00:30:00.000Z');

const boardUrl = (uid: string): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;

const line = (options?: Record<string, unknown>) => ({
  kind: 'line',
  legendFormat: '{{host}}',
  legend: { mode: 'list' },
  ...(options === undefined ? {} : { options }),
});

const PANELS: PanelInput[] = [
  { id: 'p-1', title: 'Default', text: 'tooltip_three', grid: [0, 0, 6, 8], vis: line() },
  {
    id: 'p-2',
    title: 'Ascending',
    text: 'tooltip_three',
    grid: [6, 0, 6, 8],
    vis: line({ tooltip: { sort: 'asc' } }),
  },
  {
    id: 'p-3',
    title: 'Draw order',
    text: 'tooltip_three',
    grid: [0, 8, 6, 8],
    vis: line({ tooltip: { sort: 'none' } }),
  },
  {
    id: 'p-4',
    title: 'Single',
    text: 'tooltip_three',
    grid: [6, 8, 6, 8],
    vis: line({ tooltip: { mode: 'single' } }),
  },
  {
    id: 'p-5',
    title: 'Hidden',
    text: 'tooltip_three',
    grid: [0, 16, 6, 8],
    vis: line({ tooltip: { mode: 'hidden' } }),
  },
];

const panelOf = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

interface Geometry {
  readonly x: (ms: number) => number;
  readonly y: (v: number) => number;
}

/** Page coordinates of a frame's time and value (its `data-plot`, `data-view`, `data-value-axis`). */
async function geometry(frame: Locator): Promise<Geometry> {
  await frame.scrollIntoViewIfNeeded();
  await expect(frame).toHaveAttribute('data-frame-ready', 'true', { timeout: 15_000 });
  const box = await frame.locator('canvas').first().boundingBox();
  const [px = 0, py = 0, pw = 0, ph = 0] = ((await frame.getAttribute('data-plot')) ?? '')
    .split(',')
    .map(Number);
  const [from = 0, to = 0] = ((await frame.getAttribute('data-view')) ?? '').split(':').map(Number);
  const [lo = 0, hi = 0] = ((await frame.getAttribute('data-value-axis')) ?? '')
    .split(',')
    .map(Number);
  if (box === null || !(pw > 0 && ph > 0 && to > from && hi > lo)) throw new Error('no plot');
  return {
    x: (ms) => box.x + px + ((ms - from) / (to - from)) * pw,
    y: (v) => box.y + py + (1 - (v - lo) / (hi - lo)) * ph,
  };
}

/** The tooltip card's row names, in order. */
const rowNames = (frame: Locator): Promise<string[]> =>
  frame.locator('[data-chart-tooltip] [data-row] [data-name]').allTextContents();

test.describe('e2e:panel-tooltip (Canvas 2D board)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
  test.beforeEach(({}, info) => {
    test.skip(TIERS[info.project.name] !== undefined, 'the main suite only');
  });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('e2e:panel-tooltip: modes, sorts, the keyboard and the editor', async ({
    page,
    request,
  }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `Tooltip ${info.project.name} ${crypto.randomUUID()}`, PANELS);
    await page.goto(boardUrl(uid));
    const frameOf = (title: string): Locator => panelOf(page, title).locator('[data-chart-frame]');
    const hover = async (title: string, value: number, dy = 0): Promise<Locator> => {
      const frame = frameOf(title);
      const g = await geometry(frame);
      await page.mouse.move(g.x(MIDDLE), g.y(value) + dy);
      return frame;
    };

    // All: highest first by default, lowest first, the legend's (draw) order.
    await test.step('all and its sorts', async () => {
      let frame = await hover('Default', 20);
      await expect.poll(() => rowNames(frame)).toEqual(['b', 'c', 'a']);
      frame = await hover('Ascending', 20);
      await expect.poll(() => rowNames(frame)).toEqual(['a', 'c', 'b']);
      frame = await hover('Draw order', 20);
      const legend = await panelOf(page, 'Draw order')
        .locator('[data-panel-legend="list"] li [data-legend-item]')
        .evaluateAll((els) => els.map((e) => e.getAttribute('title') ?? ''));
      expect(legend).toHaveLength(3);
      await expect.poll(() => rowNames(frame)).toEqual(legend);
    });

    // Single: the hovered line's row; off every line the nearest row, which stands out as well.
    await test.step('single', async () => {
      let frame = await hover('Single', 30);
      await expect.poll(() => rowNames(frame)).toEqual(['b']);
      await expect(frame).toHaveAttribute('data-emphasis', /^[0-9a-f]{16}$/);
      frame = await hover('Single', 30, 12);
      await expect.poll(() => rowNames(frame)).toEqual(['b']);
      await expect(frame).toHaveAttribute('data-emphasis', /^[0-9a-f]{16}$/);
      frame = await hover('Single', 10);
      await expect.poll(() => rowNames(frame)).toEqual(['a']);
    });

    // Hidden: no card; the time pill stays, and the keyboard reads the rows in the sort order.
    await test.step('hidden and the keyboard', async () => {
      const frame = await hover('Hidden', 20);
      await expect(frame.locator('[data-hover-time]')).toBeVisible();
      await expect(frame.locator('[data-chart-tooltip]')).toBeHidden();
      await page.mouse.move(5, 5);
      const slider = frame.getByRole('slider');
      await slider.focus();
      await page.keyboard.press('End');
      await expect(slider).toHaveAttribute('aria-valuetext', /: b 30, 1 of 3$/);
      await page.keyboard.press('ArrowDown');
      await expect(slider).toHaveAttribute('aria-valuetext', /: c 20, 2 of 3$/);
      await expect(frame.locator('[data-chart-tooltip]')).toBeHidden();
      await page.keyboard.press('Escape');
    });

    // The editor, by keyboard: Mode Single, Sort Ascending, then save.
    await test.step('the editor', async () => {
      await page.locator('body').press('Shift+E');
      await expect(page.getByRole('button', { name: 'Done' })).toBeVisible();
      await page.getByRole('button', { name: 'Panel menu: Default' }).focus();
      await page.keyboard.press('Enter');
      const edit = page.getByRole('menuitem', { name: 'Edit panel' });
      await expect(edit).toBeVisible();
      for (let i = 0; i < 12; i++) {
        if (await edit.evaluate((el) => el === document.activeElement)) break;
        await page.keyboard.press('ArrowDown');
      }
      await page.keyboard.press('Enter');
      const editor = page.getByRole('dialog', { name: 'Edit panel' });
      const style = editor.locator('[data-style-section]');
      await expect(style).toBeVisible();
      const choose = async (group: string, option: string): Promise<void> => {
        const radios = style.getByRole('radiogroup', { name: group, exact: true });
        const target = radios.getByRole('radio', { name: option, exact: true });
        await radios.getByRole('radio', { checked: true }).focus();
        // The arrow keys move along the group (no wrap): right, then left.
        for (const key of ['ArrowRight', 'ArrowLeft']) {
          for (let i = 0; i < 3; i++) {
            if (await target.evaluate((el) => el === document.activeElement)) break;
            await page.keyboard.press(key);
          }
        }
        await expect(target).toBeFocused();
        await page.keyboard.press('Space');
        await expect(target).toBeChecked();
      };
      await choose('Mode', 'Single');
      await choose('Sort', 'Ascending');
      await page.keyboard.press('ControlOrMeta+s');
      await expect
        .poll(async () => {
          const r = await request.get(`${BOARDS_API}/${uid ?? ''}`);
          const b = (await r.json()) as {
            spec: { panels: { vis: { options?: { tooltip?: unknown } } }[] };
          };
          return b.spec.panels[0]?.vis.options?.tooltip;
        })
        .toEqual({ mode: 'single', sort: 'asc' });
    });
  });
});

test.describe('e2e:panel-tooltip (engine)', () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
  test.beforeEach(({}, info) => {
    test.skip(TIERS[info.project.name] === undefined, 'engine projects only');
  });

  /** The tooltip's rows as `name=value`. */
  const rows = (frame: Locator): Promise<string[]> =>
    frame
      .locator('[data-chart-tooltip] [data-row]')
      .evaluateAll((els) =>
        els.map(
          (r) =>
            `${r.querySelector('[data-name]')?.textContent ?? ''}=${r.querySelector('[data-value]')?.textContent ?? ''}`,
        ),
      );

  /** Opens `line-multi` with `query`, its frame and the page point at fractions (fx, fy) of the plot. */
  async function at(
    page: Page,
    query: string,
    engine: string,
    fx: number,
    fy: number | 'top',
  ): Promise<{ frame: Locator; x: number; y: number }> {
    await open(page, `${SET_3D}${query}`);
    const frame = chart(page, 'line-multi');
    await frame.scrollIntoViewIfNeeded();
    await expect(frame).toHaveAttribute('data-frame-ready', 'true', { timeout: 20_000 });
    await expect(liveCanvas(page, 'line-multi')).toHaveAttribute('data-engine', engine, {
      timeout: 20_000,
    });
    const box = await frame.locator('canvas:not([data-retired])').first().boundingBox();
    const [px = 0, py = 0, pw = 0, ph = 0] = ((await frame.getAttribute('data-plot')) ?? '')
      .split(',')
      .map(Number);
    if (box === null || !(pw > 0 && ph > 0)) throw new Error('no plot');
    const y = fy === 'top' ? box.y + py + 1 : box.y + py + fy * ph;
    return { frame, x: box.x + px + fx * pw, y };
  }

  test('e2e:panel-tooltip: the engine card, and a right-axis series first as Canvas 2D', async ({
    page,
  }, info) => {
    test.setTimeout(180_000);
    await leg(info, async () => {
      const { query: tier, engine } = tierOf(info);
      // At the plot's top edge the nearest row is the highest: the `all` card's first.
      let p = await at(page, `&tooltip=all${tier}`, engine, 0.5, 'top');
      await page.mouse.move(p.x, p.y);
      // Without moving again: once the first frame is there, however long it takes to draw.
      await expect
        .poll(async () => (await rows(p.frame)).length, { timeout: 30_000 })
        .toBeGreaterThan(1);
      const all = await rows(p.frame);
      p = await at(page, `&tooltip=single${tier}`, engine, 0.5, 'top');
      // The first frame is there, however long it takes to draw: until then no row tells where the lines are.
      await page.mouse.move(p.x, p.y);
      await expect(p.frame.locator('[data-hover-time]')).toBeVisible({ timeout: 30_000 });
      // From the top down, the first line within reach is the highest.
      await expect(async () => {
        p = { ...p, y: p.y + 8 };
        await page.mouse.move(p.x, p.y);
        expect(await rows(p.frame)).toHaveLength(1);
      }).toPass({ intervals: [100] });
      const [pod = '', value = ''] = all[0]?.split('=') ?? [];
      expect(pod).toMatch(/^pod-\d+$/);
      // The one has its labels, in rows of their own.
      await expect.poll(() => rows(p.frame), { timeout: 30_000 }).toEqual([`=${value}`]);
      await expect(p.frame.locator('[data-label-row="own"]')).toHaveText([`pod${pod}`]);

      // A right-axis series first (its own times): the same picture as Canvas 2D's.
      const read = async (query: string, drawnBy: string) => {
        const a = await at(page, `&rightFirst=1&tooltip=all${query}`, drawnBy, 0.4, 0.5);
        await page.mouse.move(a.x, a.y);
        await expect
          .poll(async () => (await rows(a.frame)).length, { timeout: 30_000 })
          .toBeGreaterThan(1);
        const pill = await a.frame.locator('[data-hover-time]').textContent();
        const list = await rows(a.frame);
        await page.mouse.click(a.x, a.y);
        await expect(a.frame).not.toHaveAttribute('data-selection-keys', '');
        const keys = await a.frame.getAttribute('data-selection-keys');
        const s = await at(page, `&rightFirst=1&tooltip=single${query}`, drawnBy, 0.4, 0.5);
        await page.mouse.move(s.x, s.y);
        await expect.poll(async () => (await rows(s.frame)).length, { timeout: 30_000 }).toBe(1);
        return { pill, list, keys, single: await rows(s.frame) };
      };
      const wasm = await read(tier, engine);
      const c2d = await read('&engine=canvas2d', 'canvas2d');
      expect(wasm.list.length).toBeGreaterThan(1);
      expect(wasm).toEqual(c2d);
    });
  });
});

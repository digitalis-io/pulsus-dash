/**
 * `e2e:board-legend-beside` (#888 part D3; T22-019, T25-016): against the PulsusDB fake's BFF, with answers made in the
 * page: a legend table and a list with values at the right of their charts. The chart's box and each column's width
 * are the same at rest, while the chart is hovered, and after a refresh with longer values and one series more, with
 * scrollbars that take room. The table is sorted and a series is isolated and selected by keyboard; full screen
 * decides by its own size; in a narrow panel and on a phone the legend is below, and the editor says so.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard, type PanelInput } from './boardApi.ts';
import { axeSerious } from './helpers.ts';
import { answerWith, boardUrl, drawn, panel, type Answer } from './legendBeside.ts';

const pods = (n: number): string[] =>
  Array.from({ length: n }, (_, i) => `checkout-worker-${String(i)}-7d9f8b6c5d-x2x9z`);
const RIGHT = { mode: 'table', placement: 'right' };
const line = (
  id: string,
  title: string,
  grid: [number, number, number, number],
  legend: Record<string, unknown>,
): PanelInput => ({
  id,
  title,
  grid,
  text: `load_${id.replace('-', '_')}`,
  vis: { kind: 'line', legendFormat: '{{pod}}', unit: { id: 'milliseconds' }, legend },
});
const PANELS: PanelInput[] = [
  line('p-1', 'Table', [0, 0, 6, 6], {
    ...RIGHT,
    columns: ['last'],
    sort: { by: 'last', order: 'desc' },
  }),
  line('p-2', 'List', [6, 0, 6, 6], { mode: 'list', placement: 'right' }),
  line('p-3', 'Wide', [0, 6, 12, 7], { ...RIGHT, columns: ['min', 'mean', 'max', 'last'] }),
  line('p-4', 'Narrow', [0, 13, 4, 8], { ...RIGHT, columns: ['last'] }),
  // Judged values that are longer than their cells.
  {
    id: 'p-5',
    title: 'Judged',
    grid: [4, 13, 8, 6],
    text: 'load_p_5',
    vis: {
      kind: 'line',
      legendFormat: '{{pod}}',
      unit: { id: 'custom', suffix: 'transactions/min' },
      thresholds: { direction: 'above', steps: [{ value: 1, state: 'failing', label: '' }] },
      legend: { ...RIGHT, columns: ['max', 'last'], sort: { by: 'last', order: 'desc' } },
    },
  },
];

const table = (p: Locator): Locator => p.locator('[data-panel-legend="table"]');
const hovered = (p: Locator): Locator => p.locator('[data-hovered-label]');

interface Shape {
  readonly chart: readonly number[];
  readonly legend: readonly number[];
  readonly columns: readonly number[];
}
/** The boxes of the chart and the legend in a panel, and its columns' widths. */
const shape = (p: Locator): Promise<Shape> =>
  p.locator('[data-legend]').evaluate((stack) => {
    const box = (el: Element | null): number[] => {
      const r = el?.getBoundingClientRect();
      return r === undefined ? [] : [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 100));
    };
    return {
      chart: box(stack.firstElementChild),
      legend: box(stack.querySelector('[data-panel-legend]')),
      columns: [...stack.querySelectorAll('th')].map((h) =>
        Math.round(h.getBoundingClientRect().width * 100),
      ),
    };
  });

/** Moves the pointer onto the middle of the chart of `p`. */
async function onChart(page: Page, p: Locator): Promise<void> {
  const box = await p.locator('[data-legend] > div').first().boundingBox();
  if (box === null) throw new Error('no chart');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.move(box.x + box.width / 2 + 3, box.y + box.height / 2);
}

// Scrollbars that take room, as on most desktops; the browser of the tests hides them otherwise.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

test.describe('e2e:board-legend-beside (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 1500 } });

  let uid: string | null = null;
  let now: Answer;
  test.beforeEach(async ({ page, request }, info) => {
    now = { names: pods(6), scale: 1 };
    await answerWith(page, () => now);
    uid = await createBoard(request, `Beside ${info.project.name} ${crypto.randomUUID()}`, PANELS);
  });
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('nothing moves: at rest, hovered, longer values, more series', async ({ page }) => {
    await page.goto(boardUrl(uid ?? ''));
    await drawn(page, 5);
    const charts = ['Table', 'List', 'Wide'].map((title) => panel(page, title));
    for (const p of charts)
      await expect(p.locator('[data-legend]')).toHaveAttribute('data-legend-placement', 'right');
    await page.mouse.move(2, 2);
    const rest = await Promise.all(charts.map(shape));
    expect(rest.map((s) => s.columns.length)).toEqual([2, 0, 5]);
    // Each value 96 px, the name's text at least 120.
    for (const s of [rest[0], rest[2]]) {
      for (const w of s?.columns.slice(1) ?? []) expect(w).toBe(9600);
      expect(s?.columns[0] ?? 0).toBeGreaterThanOrEqual(15_600);
    }
    // The legend has the height of the chart.
    for (const s of rest) expect(s.legend[3]).toBe(s.chart[3]);

    for (const [i, p] of charts.entries()) {
      await onChart(page, p);
      if (i !== 1) {
        await expect(hovered(p)).toHaveText(/^\d\d:\d\d$/);
        await expect(p.getByRole('button', { name: /^Value at \d\d:\d\d$/ })).toHaveCount(1);
      } else await page.waitForTimeout(300);
      expect(await shape(p), `hovered ${String(i)}`).toEqual(rest[i]);
    }
    await page.mouse.move(2, 2);

    const items = panel(page, 'List').locator('[data-legend-item]');
    for (const next of [
      { names: pods(6), scale: 98_765.4321 },
      { names: pods(7), scale: 98_765.4321 },
      { names: pods(60), scale: 1 },
    ]) {
      const before = (await items.first().textContent()) ?? '';
      now = next;
      await page.getByRole('button', { name: 'Refresh now' }).click();
      await expect(items).toHaveCount(Math.min(50, next.names.length));
      if (next.names.length === 6) await expect(items.first()).not.toHaveText(before);
      await expect(table(panel(page, 'Table')).locator('tbody tr')).toHaveCount(
        Math.min(50, next.names.length),
      );
      for (const [i, p] of charts.entries())
        expect(await shape(p), JSON.stringify([i, next.names.length])).toEqual(rest[i]);
    }
    // A long name is cut and whole in the row's title; the value too.
    const row = table(panel(page, 'Table')).locator('tbody tr').first();
    await expect(row).toHaveAttribute('title', /^checkout-worker-\d+-7d9f8b6c5d-x2x9z\nLast \d/);
  });

  test('long judged values bring no scrollbar; rows keep their places under the pointer', async ({
    page,
  }) => {
    await page.goto(boardUrl(uid ?? ''));
    await drawn(page, 5);
    const judged = table(panel(page, 'Judged'));
    await expect(judged).toHaveAttribute('data-placement', 'right');
    const cell = judged.locator('td[data-state="failing"]').last();
    // Cut, or this proves nothing.
    expect(await cell.evaluate((c) => c.scrollWidth > c.clientWidth)).toBe(true);
    const region = judged.getByRole('region');
    expect(
      await region.evaluate((r) => [
        r.scrollWidth - r.clientWidth,
        (r as HTMLElement).offsetHeight - r.clientHeight,
      ]),
    ).toEqual([0, 0]);
    const order = (): Promise<string[]> =>
      judged
        .locator('tbody tr')
        .evaluateAll((all) => all.map((r) => /worker-(\d+)/.exec(r.textContent)?.[1] ?? ''));
    expect(await order()).toEqual(['5', '4', '3', '2', '1', '0']);
    await judged.locator('tbody tr').nth(1).hover();
    const before = (await cell.textContent()) ?? '';
    // The values turn round: the last is now the highest.
    now = { names: pods(6), scale: -1 };
    await page.getByRole('button', { name: 'Refresh now' }).dispatchEvent('click');
    await expect(judged.locator('tbody tr').last()).not.toContainText(before);
    expect(await order()).toEqual(['5', '4', '3', '2', '1', '0']);
    await page.mouse.move(2, 2);
    await expect.poll(order).toEqual(['0', '1', '2', '3', '4', '5']);
  });

  test('sorted, isolated and selected by keyboard; full screen has its own place', async ({
    page,
  }) => {
    await page.goto(boardUrl(uid ?? ''));
    await drawn(page, 5);
    const wide = panel(page, 'Wide');
    const names = (): Promise<string[]> =>
      table(wide)
        .locator('tbody tr')
        .evaluateAll((all) => all.map((r) => /worker-(\d+)/.exec(r.textContent)?.[1] ?? ''));
    expect(await names()).toEqual(['0', '1', '2', '3', '4', '5']);
    // The stored sort of the first panel.
    const last = table(panel(page, 'Table')).locator('th').last();
    await expect(last).toHaveAttribute('aria-sort', 'descending');
    await expect(table(panel(page, 'Table')).locator('tbody tr').first()).toContainText('worker-5');
    // Chart first, then the legend: its scroll region, its headers, its rows.
    await table(wide).getByRole('region').focus();
    for (let i = 0; i < 4; i++) await page.keyboard.press('Tab');
    await expect(table(wide).getByRole('button', { name: 'Max', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    expect(await names()).toEqual(['5', '4', '3', '2', '1', '0']);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    const first = table(wide).getByRole('button', { name: /worker-5/ });
    await expect(first).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Enter');
    await expect(first).toHaveAttribute('aria-pressed', 'false');
    // No Select toggles beside; the chart selects, and the row shows it.
    await expect(table(wide).getByRole('button', { name: /^Select/ })).toHaveCount(0);
    await expect(
      table(panel(page, 'Narrow'))
        .getByRole('button', { name: /^Select/ })
        .first(),
    ).toBeVisible();
    const slider = wide.getByRole('slider').first();
    await slider.focus();
    const idle = (await slider.getAttribute('aria-valuetext')) ?? '';
    await page.keyboard.press('ArrowLeft');
    await expect(slider).not.toHaveAttribute('aria-valuetext', idle);
    await page.keyboard.press('Enter');
    await expect(table(wide).locator('tr[data-row-selected]')).toHaveCount(1);

    // Below on the board, beside at full screen.
    await page.keyboard.press('Escape');
    const narrow = panel(page, 'Narrow');
    await expect(table(narrow)).not.toHaveAttribute('data-placement', 'right');
    await narrow.hover();
    await page.getByRole('button', { name: 'Full screen: Narrow' }).click();
    const full = page.getByRole('dialog');
    await expect(full.locator('[data-panel-legend="table"]')).toHaveAttribute(
      'data-placement',
      'right',
    );
  });

  test('set in the editor, saved and reloaded; a narrow panel is told', async ({
    page,
    request,
  }) => {
    await page.goto(boardUrl(uid ?? ''));
    await drawn(page, 5);
    const edit = async (title: string): Promise<Locator> => {
      await panel(page, title).hover();
      await page.getByRole('button', { name: `Panel menu: ${title}` }).click();
      await page.getByRole('menuitem', { name: 'Edit panel' }).click();
      return page.getByRole('dialog', { name: 'Edit panel' });
    };
    const note = 'Shown below on the board: beside the chart it needs a wider panel.';
    let d = await edit('Table');
    const values = d.getByRole('group', { name: 'Values' });
    await expect(values.getByRole('checkbox', { name: 'Last' })).toBeDisabled();
    await expect(d.getByText(note)).toHaveCount(0);
    // Two values need a wider panel than this one: the board decides, not the preview.
    await values.getByText('Max', { exact: true }).click();
    await expect(d.getByText(note)).toBeVisible();
    await values.getByText('Last', { exact: true }).click();
    await expect(d.getByText(note)).toHaveCount(0);
    await d.getByRole('button', { name: /Sort by$/ }).click();
    await page.getByRole('option', { name: 'Name' }).click();
    await d.getByText('Z to A').click();
    await expect(
      d.locator('[data-panel-preview] [data-panel-legend] tbody tr').first(),
    ).toContainText('worker-5');
    await d.getByRole('button', { name: 'Done' }).last().click();
    await expect(d).toHaveCount(0);
    const stored = async (): Promise<unknown> => {
      const r = await request.get(`${BOARDS_API}/${uid ?? ''}`);
      const b = (await r.json()) as { spec: { panels: { vis: { legend?: unknown } }[] } };
      return b.spec.panels[0]?.vis.legend;
    };
    await expect.poll(stored, { timeout: 15_000 }).toEqual({
      ...RIGHT,
      columns: ['max'],
      sort: { by: 'series', order: 'desc' },
    });
    await page.reload();
    await drawn(page, 5);
    const legend = table(panel(page, 'Table'));
    await expect(legend).toHaveAttribute('data-placement', 'right');
    await expect(legend.locator('th')).toHaveText(['Series', 'Max']);
    await expect(legend.locator('tbody tr').first()).toContainText('worker-5');
    d = await edit('Narrow');
    await expect(d.getByText(note)).toBeVisible();
  });

  test('no serious accessibility problem in either theme', async ({ page }) => {
    await page.goto(boardUrl(uid ?? ''));
    await drawn(page, 5);
    for (const theme of ['dark', 'light']) {
      await page.evaluate((t) => {
        document.documentElement.dataset['theme'] = t;
      }, theme);
      await page.waitForTimeout(400);
      expect(await axeSerious(page), theme).toEqual([]);
    }
  });

  test.describe('on a phone', () => {
    test.use({ viewport: { width: 440, height: 1500 }, hasTouch: true });
    test('every legend is below its chart', async ({ page }) => {
      await page.goto(boardUrl(uid ?? ''));
      // Alone in its row; the others have no room for a plot at this width.
      const wide = panel(page, 'Wide');
      await expect(wide.locator('[data-frame-ready="true"]')).toHaveCount(1, { timeout: 15_000 });
      const box = await shape(wide);
      expect(box.legend[1] ?? 0).toBeGreaterThan((box.chart[1] ?? 0) + (box.chart[3] ?? 0));
      await expect(page.locator('[data-legend-placement="right"]')).toHaveCount(0);
      // A tap isolates.
      const chip = wide.locator('[data-panel-legend] [aria-pressed]').first();
      await chip.tap();
      await expect(chip).toHaveAttribute('aria-pressed', 'true');
    });
  });
});

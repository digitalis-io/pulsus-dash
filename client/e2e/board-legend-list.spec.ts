/**
 * List legends against the PulsusDB fake through the http-mode BFF (#295, VIZ-057, T22-019): a
 * 12-series line panel 6 rows high keeps its plot at full height with a two-line list at the
 * bottom; a right list sits beside a full-height plot; an item isolates its series. The window is
 * the one the `legend-list-twelve` transcript's samples are on.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard, type PanelInput } from './boardApi.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';
const QUERY = 'ch_queries';

const boardUrl = (uid: string): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

const PANELS: PanelInput[] = [
  {
    id: 'p-1',
    title: 'Queries',
    text: QUERY,
    grid: [0, 0, 6, 6],
    vis: { kind: 'line', legendFormat: '{{instance}}', legend: { mode: 'list' } },
  },
  {
    id: 'p-2',
    title: 'Queries right',
    text: QUERY,
    grid: [6, 0, 6, 6],
    vis: {
      kind: 'line',
      legendFormat: '{{instance}}',
      legend: { mode: 'list', placement: 'right', value: 'none' },
    },
  },
];

interface Box {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

/** The boxes of the panel's frame stack, chart cell and list legend, and its item tops. */
async function geometry(p: Locator): Promise<{
  stack: Box;
  cell: Box;
  list: Box;
  tops: number[];
  overflow: number;
}> {
  return p.locator('[data-legend="list"]').evaluate((stack) => {
    const box = (el: Element | null): Box => {
      const r = el?.getBoundingClientRect();
      return { top: r?.top ?? 0, bottom: r?.bottom ?? 0, left: r?.left ?? 0, right: r?.right ?? 0 };
    };
    const list = stack.querySelector('[data-panel-legend="list"]');
    const items = list?.querySelector('ul') ?? null;
    return {
      stack: box(stack),
      cell: box(stack.firstElementChild),
      list: box(list),
      tops: [
        ...new Set(
          [...stack.querySelectorAll('[data-legend-item]')].map((i) =>
            Math.round(i.getBoundingClientRect().top),
          ),
        ),
      ],
      overflow: items === null ? -1 : items.scrollHeight - items.clientHeight,
    };
  });
}

test.describe('e2e:board-legend-list (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('e2e:board-legend-list', async ({ page, request }, info) => {
    test.setTimeout(90_000);
    uid = await createBoard(request, `List ${info.project.name} ${crypto.randomUUID()}`, PANELS);
    await page.goto(boardUrl(uid));
    const bottom = panel(page, 'Queries');
    const right = panel(page, 'Queries right');
    // The first board a fresh WebKit loads draws 4 to 6 s after the navigation (its lazy chunks
    // compile cold), past the 5 s default; as the first test of a WebKit worker this one did.
    await expect(bottom.locator('[data-frame-ready="true"]')).toHaveCount(1, { timeout: 15_000 });
    await expect(right.locator('[data-frame-ready="true"]')).toHaveCount(1);

    // Bottom: 12 items with their last values in two lines, no scrolling; the plot takes the rest.
    const list = bottom.locator('[data-panel-legend="list"]');
    await expect(list.locator('[data-legend-item]')).toHaveCount(12);
    await expect(list.locator('[data-legend-value]')).toHaveCount(12);
    await expect(list.locator('[data-legend-item]').first()).toHaveAttribute('title', 'n1');
    const g = await geometry(bottom);
    expect(g.tops).toHaveLength(2);
    expect(g.overflow).toBeLessThanOrEqual(0);
    expect(g.list.bottom - g.list.top).toBeLessThanOrEqual(48.5);
    expect(Math.abs(g.cell.top - g.stack.top)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(g.list.bottom - g.stack.bottom)).toBeLessThanOrEqual(0.5);
    // The 8 px stack gap is the only space between the plot and the list.
    expect(g.list.top - g.cell.bottom).toBeLessThanOrEqual(8.5);
    expect(g.cell.bottom - g.cell.top).toBeGreaterThanOrEqual(g.stack.bottom - g.stack.top - 57);
    await expect(bottom.locator('table')).toHaveCount(0);

    // Right: a column beside a full-height plot, names only.
    const side = right.locator('[data-panel-legend="list"]');
    await expect(side).toHaveAttribute('data-placement', 'right');
    await expect(side.locator('[data-legend-item]')).toHaveCount(12);
    await expect(side.locator('[data-legend-value]')).toHaveCount(0);
    const r = await geometry(right);
    expect(Math.abs(r.cell.top - r.stack.top)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(r.cell.bottom - r.stack.bottom)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(r.list.right - r.stack.right)).toBeLessThanOrEqual(0.5);
    expect(r.list.right - r.list.left).toBeLessThanOrEqual((r.stack.right - r.stack.left) / 3 + 1);

    // An item isolates its series locally, and again shows all.
    const first = list.locator('[data-legend-item]').first();
    await first.click();
    await expect(first).toHaveAttribute('aria-pressed', 'true');
    await first.click();
    await expect(first).toHaveAttribute('aria-pressed', 'false');
  });
});

/**
 * `e2e:stat-wall` (#423; T22-004, T22-006, T22-023, ADR-0097): a stat of many series in a small panel draws a cell for
 * each, whose hover, focus and click are a tile's; eight in a wide, low panel stand in one row; and no text of the panel
 * touches its edge.
 */
import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard, type PanelInput } from './boardApi.ts';
import { boardUrl, panel } from './legendBeside.ts';
import { answerValues, UP_DOWN } from './mappedBoard.ts';

const named = (n: number, of: (i: number) => number): Record<string, number> =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [`probe-${String(i).padStart(3, '0')}`, of(i)]),
  );
const ANSWERS = {
  up: named(102, (i) => (i % 34 === 5 ? 0 : 1)),
  days: named(8, (i) => 12 + 9.5 * i),
  many: named(450, (i) => (i > 420 ? 0 : 1)),
};
const PANELS: readonly PanelInput[] = [
  {
    id: 'p-1',
    title: 'Status',
    text: 'up',
    grid: [0, 0, 2, 3],
    vis: {
      kind: 'stat',
      legendFormat: '{{service}}',
      fields: { defaults: { mappings: UP_DOWN } },
    },
  },
  {
    id: 'p-2',
    title: 'Expiry',
    text: 'days',
    grid: [2, 0, 5, 3],
    vis: {
      kind: 'stat',
      legendFormat: '{{service}}',
      thresholds: { direction: 'below', steps: [{ value: 14, state: 'watch', label: '' }] },
    },
  },
  {
    id: 'p-3',
    title: 'Many',
    text: 'many',
    grid: [7, 0, 2, 3],
    vis: {
      kind: 'stat',
      legendFormat: '{{service}}',
      fields: { defaults: { mappings: UP_DOWN } },
    },
  },
];

test.describe('e2e:stat-wall (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('e2e:stat-wall', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    await answerValues(page, ANSWERS);
    uid = await createBoard(request, `wall ${info.project.name} ${crypto.randomUUID()}`, PANELS);
    await page.goto(boardUrl(uid));
    const status = panel(page, 'Status');
    const cells = status.locator('[data-stat-tile]');
    await expect(cells).toHaveCount(102);
    await expect(status.locator('[data-stat-tiles]')).toHaveAttribute('data-stat-tiles', 'wall');
    // The three that are down are drawn in another colour than the rest, inside the panel.
    const down = status.locator('[data-stat-tile][data-state="failing"]');
    await expect(down).toHaveCount(3);
    const frame = await status.boundingBox();
    for (const cell of [cells.first(), cells.last(), down.first()]) {
      const b = await cell.boundingBox();
      if (frame === null || b === null) throw new Error('no box');
      expect(Math.min(b.width, b.height)).toBeGreaterThanOrEqual(6);
      expect(b.x - frame.x).toBeGreaterThanOrEqual(6);
      expect(frame.x + frame.width - b.x - b.width).toBeGreaterThanOrEqual(6);
      expect(frame.y + frame.height - b.y - b.height).toBeGreaterThanOrEqual(6);
    }
    const canvas = status.locator('canvas').first();
    const colours = await canvas.evaluate((el: HTMLCanvasElement) => {
      const flat = document.createElement('canvas');
      flat.width = el.width;
      flat.height = el.height;
      const ctx = flat.getContext('2d');
      ctx?.drawImage(el, 0, 0);
      const d = ctx?.getImageData(0, 0, el.width, el.height).data ?? new Uint8ClampedArray();
      let [red, green] = [0, 0];
      for (let i = 0; i < d.length; i += 4) {
        const [r = 0, g = 0, , a = 0] = d.subarray(i, i + 4);
        if (a < 200) continue;
        if (r > 150 && g < 90) red += 1;
        if (g > 90 && r < 60) green += 1;
      }
      return { red, green };
    });
    expect(colours.red).toBeGreaterThan(50);
    expect(colours.green).toBeGreaterThan(1500);

    // Hover, keys and click as on a tile.
    await down.first().hover();
    const tip = status.locator('[data-stat-tooltip]:not([hidden])');
    await expect(tip).toContainText('probe-');
    await expect(tip).toContainText('DOWN');
    await expect(tip).toContainText('Failing');
    await cells.first().focus();
    await page.keyboard.press('End');
    await expect(cells.last()).toBeFocused();
    await down.first().click();
    await expect(page.locator('[data-inspector-value]')).toContainText('DOWN');

    // Eight in one row, each with its value.
    const row = panel(page, 'Expiry').locator('[data-stat-tile]');
    await expect(row).toHaveCount(8);
    const tops = await row.evaluateAll((all) => all.map((x) => x.getBoundingClientRect().top));
    expect(new Set(tops).size).toBe(1);

    // Over the cap: the problems are all there, and the header has the rest to say.
    const many = panel(page, 'Many');
    await expect(many.locator('[data-stat-tile]')).toHaveCount(400);
    await expect(many.locator('[data-stat-tile][data-state="failing"]')).toHaveCount(29);
    await expect(many.locator('[data-stat-footer]')).toHaveCount(0);
    await many.getByRole('button', { name: 'Notes on Many' }).click();
    await expect(page.getByRole('dialog', { name: 'Notes on Many' })).toContainText(
      'showing 400 of 450',
    );
    // No panel says that it is a grid.
    await expect(page.getByText('shown as a grid')).toHaveCount(0);
  });
});

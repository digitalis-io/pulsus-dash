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
    grid: [0, 0, 2, 2],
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
    grid: [2, 0, 5, 2],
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
    grid: [7, 0, 2, 2],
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
    await page.keyboard.press('Escape');
    // Full screen has the line under its own tiles, and no sign for it.
    await many.hover();
    await many.getByRole('button', { name: 'Full screen: Many' }).click();
    const full = page.getByRole('dialog', { name: 'Many' });
    await expect(full.locator('[data-stat-footer]')).toContainText('showing 400 of 450');
    await expect(full.locator('[data-stat-note]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    // A click inspects; the Inspector then lies over the panels at the right.
    await down.first().click();
    await expect(page.locator('[data-inspector-value]')).toContainText('DOWN');
    // No panel says that it is a grid.
    await expect(page.getByText('shown as a grid')).toHaveCount(0);
  });

  test('e2e:stat-wall refreshes: new values, a first problem and its end move no cell', async ({
    page,
    request,
  }, info) => {
    test.setTimeout(120_000);
    const answers: Record<string, Record<string, number>> = {};
    const answer = (load: number, days: number, up: number): void => {
      for (const n of [8, 24, 60, 102]) {
        answers[`load${String(n)}`] = named(n, (i) => (i === 0 ? load : 9.2 + (i % 60)));
        answers[`days${String(n)}`] = named(n, (i) => (i === 0 ? days : 3600 * (i + 1)));
        answers[`up${String(n)}`] = named(n, (i) => (i === 0 ? up : 1));
      }
    };
    answer(99.4, 59, 1);
    await answerValues(page, answers);
    const panels = [8, 24, 60, 102].flatMap((n, row) =>
      (['load', 'days', 'up'] as const).map((kind, k) => ({
        id: `p-${String(row * 3 + k + 1)}`,
        title: `${kind} ${String(n)}`,
        text: `${kind}${String(n)}`,
        grid: [k * 3, row * 2, 3, 2],
        vis: {
          kind: 'stat',
          legendFormat: '{{service}}',
          ...(kind === 'load' ? { unit: { id: 'percent' } } : {}),
          ...(kind === 'days' ? { unit: { id: 'seconds' } } : {}),
          ...(kind === 'up' ? { fields: { defaults: { mappings: UP_DOWN } } } : {}),
        },
      })),
    ) as unknown as PanelInput[];
    uid = await createBoard(request, `walls ${info.project.name} ${crypto.randomUUID()}`, panels);
    await page.goto(boardUrl(uid));
    const tiles = page.locator('[data-stat-tile]');
    await expect(tiles).toHaveCount(3 * (8 + 24 + 60 + 102));
    const places = () =>
      page
        .locator('[data-panel]')
        .evaluateAll((all) =>
          all.map((p) => [
            p.querySelector('[data-stat-tiles]')?.getAttribute('data-stat-tiles'),
            ...[...p.querySelectorAll<HTMLElement>('[data-stat-tile]')].map((x) =>
              [x.style.left, x.style.top, x.style.width, x.style.height].join(),
            ),
          ]),
        );
    const before = await places();
    expect(before.flat()).toContain('wall');
    const first = panel(page, 'up 102').locator('[data-stat-tile][data-state="failing"]');
    for (const [load, days, up] of [
      [99.6, 61, 0],
      [100, 90_000, 1],
      [9.87, 0.012, 0],
    ] as const) {
      answer(load, days, up);
      await page.getByRole('button', { name: 'Refresh now' }).click();
      await expect(first).toHaveCount(up === 0 ? 1 : 0);
      await expect(
        panel(page, 'load 102').locator(`[data-stat-tile][data-value="${String(load)} %"]`),
      ).toHaveCount(1);
      expect(await places()).toEqual(before);
    }
  });

  test.describe('at 1.5 device pixels', () => {
    test.use({ deviceScaleFactor: 1.5 });

    test('e2e:stat-wall hover and click at a pixel ratio of 1.5', async ({
      page,
      request,
    }, info) => {
      test.setTimeout(120_000);
      await answerValues(page, ANSWERS);
      uid = await createBoard(
        request,
        `wall 1.5 ${info.project.name} ${crypto.randomUUID()}`,
        PANELS,
      );
      await page.goto(boardUrl(uid));
      const status = panel(page, 'Status');
      const down = status.locator('[data-stat-tile][data-state="failing"]');
      await expect(down).toHaveCount(3);
      expect(await page.evaluate(() => devicePixelRatio)).toBe(1.5);
      const tip = status.locator('[data-stat-tooltip]:not([hidden])');
      // Each button lies over its own cell: what is drawn under a problem's middle is its colour, and over its
      // neighbours' it isn't; and the pointer from edge to edge of the cell reads one name.
      for (let k = 0; k < 3; k++) {
        const name = (await down.nth(k).getAttribute('aria-label')) ?? '';
        const b = await down.nth(k).boundingBox();
        const c = await status.locator('canvas').first().boundingBox();
        if (b === null || c === null) throw new Error('no box');
        const red = await status
          .locator('canvas')
          .first()
          .evaluate(
            (el: HTMLCanvasElement, r) => {
              const flat = document.createElement('canvas');
              flat.width = el.width;
              flat.height = el.height;
              const ctx = flat.getContext('2d');
              ctx?.drawImage(el, 0, 0);
              const scale = el.width / el.clientWidth;
              const at = (x: number, y: number): boolean => {
                const [red = 0, green = 0] =
                  ctx?.getImageData(Math.floor(x * scale), Math.floor(y * scale), 1, 1).data ?? [];
                return red > 150 && green < 90;
              };
              // Beside the mark, just inside the cell's left edge; and as far outside of it on the row above.
              return [at(r.x + 1.2, r.y + r.h / 2), at(r.x + r.w / 2, r.y - r.h / 2)];
            },
            { x: b.x - c.x, y: b.y - c.y, w: b.width, h: b.height },
          );
        expect(red).toEqual([true, false]);
        for (const x of [b.x + 1, b.x + b.width / 2, b.x + b.width - 1]) {
          await page.mouse.move(x, b.y + b.height / 2);
          await expect(tip).toContainText(name.slice(0, name.indexOf(':')));
        }
      }
      const name = (await down.nth(1).getAttribute('aria-label')) ?? '';
      await down.nth(1).click();
      await expect(page.locator('[data-inspector-value]')).toContainText('DOWN');
      await expect(page.locator('[data-inspector]').first()).toContainText(
        name.slice(0, name.indexOf(':')),
      );
    });
  });
});

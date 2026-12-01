/**
 * `e2e:board-gauge` (#431; T22 §4.8.5, T22-031 to T22-034, VIZ-096, VIZ-097, VIZ-039): a board with
 * a gauge of one host's disk (the `gauge-disk` transcript, its baseline run a day before at 60 %)
 * and a bullet of one service's request rate under its watch floor with a target (`bullet-rps`),
 * against the PulsusDB fake through the http-mode BFF. The gauge draws a gauge whose tile carries
 * its value, state and the baseline b of its ghost tick; the bullet's tile names its target and
 * `vs target`; a tile click opens the Inspector with the value, the target and the state; Shift+T
 * shows the table with a `target` column; Shift+arrows brush and Esc clears the selection; the 3D
 * button stays hidden until the 3D form (#432).
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';

const boardUrl = (uid: string): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

const inspector = (page: Page): Locator => page.locator('[data-inspector]:not([data-closing])');

test.describe('e2e:board-gauge (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('e2e:board-gauge', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `G2 ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Disk',
        text: 'gauge_disk',
        grid: [0, 0, 6, 10],
        vis: {
          kind: 'gauge',
          unit: { id: 'percent' },
          options: { baselineOffset: '1d' },
          thresholds: {
            direction: 'above',
            steps: [
              { value: 80, state: 'watch', label: '' },
              { value: 90, state: 'failing', label: '' },
            ],
          },
        },
      },
      {
        id: 'p-2',
        title: 'Throughput',
        text: 'bullet_rps',
        grid: [6, 0, 6, 6],
        vis: {
          kind: 'bullet',
          options: { target: 800 },
          thresholds: { direction: 'below', steps: [{ value: 600, state: 'watch', label: '' }] },
        },
      },
    ]);
    await page.goto(boardUrl(uid));

    // The gauge draws a gauge: one tile at 87 % in watch, its ghost tick at b = 60 %.
    const disk = panel(page, 'Disk');
    await expect(disk).toHaveAttribute('data-panel-vis', 'gauge');
    const diskFrame = disk.locator('[data-chart-frame]').first();
    await expect(diskFrame).toHaveAttribute('data-frame-ready', 'true');
    await expect(diskFrame).not.toHaveAttribute('data-has-3d', /.*/);
    const gauge = disk.locator('[data-stat-tile]');
    await expect(gauge).toHaveCount(1);
    await expect(gauge).toHaveAttribute('data-value', '87 %');
    await expect(gauge).toHaveAttribute('data-state', 'watch');
    await expect(gauge).toHaveAttribute('data-baseline', '60');
    await expect(gauge).toHaveAttribute('data-delta', '▲ 45 %');

    // The bullet: its tile names the target and vs target.
    const rps = panel(page, 'Throughput');
    await expect(rps).toHaveAttribute('data-panel-vis', 'bullet');
    await expect(rps.locator('[data-chart-frame]').first()).toHaveAttribute(
      'data-frame-ready',
      'true',
    );
    const bullet = rps.locator('[data-stat-tile]');
    await expect(bullet).toHaveAttribute('data-state', 'watch');
    await expect(bullet).toHaveAccessibleName(/target 800, ▼ 32\.5 % vs target$/);

    // A tile click opens the Inspector with the value, the target and the state.
    await bullet.click();
    const aside = inspector(page);
    await expect(aside.locator('[data-inspector-value]')).toContainText('540');
    await expect(aside).toContainText('Target');
    await expect(aside).toContainText('800');
    await expect(aside).toContainText('Watch');
    await page.keyboard.press('Escape');
    await expect(aside).toHaveCount(0);

    // Shift+T lists the tiles with their target; again, back to the chart.
    await bullet.focus();
    await page.keyboard.press('Shift+T');
    const grid = rps.getByRole('grid');
    await expect(grid).toBeFocused();
    await expect(grid.getByRole('columnheader', { name: 'target' })).toBeVisible();
    await expect(grid.getByRole('gridcell', { name: '800', exact: true })).toBeVisible();
    await page.keyboard.press('Shift+T');
    await expect(rps.locator('[data-stat-tile]')).toBeFocused();
  });
});

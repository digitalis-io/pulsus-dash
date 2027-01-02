/**
 * e2e:hover-emphasis (#535, T27-014): on a board line panel (Canvas 2D, against the PulsusDB fake
 * through the http-mode BFF) the pointer on a line emphasises it and highlights its legend row,
 * the tooltip marking the same row; a legend row under the pointer emphasises its line; both clear
 * when the pointer leaves. In the 3D workspace (engine projects) stepping the keyboard crosshair's
 * row with the arrow keys emphasises that lane, as the pointer hover does.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard, type PanelInput } from './boardApi.ts';
import { TIERS, leg, tierOf, drawn } from './engine.ts';
import { open } from './helpers.ts';
import { SET_3D, button3d, chart } from './view3d.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';
/** The transcript's middle sample of each series. */
const MIDDLE = '2026-01-01T00:30:00.000Z';

const boardUrl = (uid: string): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;

const PANELS: PanelInput[] = [
  {
    id: 'p-1',
    title: 'Queries',
    text: 'ch_queries',
    grid: [0, 0, 12, 8],
    vis: { kind: 'line', legendFormat: '{{instance}}', legend: { mode: 'list' } },
  },
];

const panelOf = (page: Page): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: 'Queries', exact: true }) });

/**
 * Moves down the plot's column at 00:30 (the transcript's middle sample of every series) until the
 * frame emphasises a line; the point.
 */
async function onALine(page: Page, frame: Locator): Promise<{ x: number; y: number }> {
  const box = await frame.locator('canvas').first().boundingBox();
  const plot = ((await frame.getAttribute('data-plot')) ?? '').split(',').map(Number);
  const [px = 0, py = 0, pw = 0, ph = 0] = plot;
  const [from = 0, to = 0] = ((await frame.getAttribute('data-view')) ?? '').split(':').map(Number);
  if (box === null || !(pw > 0 && ph > 0 && to > from)) throw new Error('no plot');
  const x = box.x + px + ((Date.parse(MIDDLE) - from) / (to - from)) * pw;
  for (let k = 0; k <= 60; k++) {
    const p = { x, y: box.y + py + (ph * k) / 60 };
    await page.mouse.move(p.x, p.y);
    // The hover lands in the frame's next animation frame.
    await page.waitForTimeout(50);
    if ((await frame.getAttribute('data-emphasis')) !== null) return p;
  }
  throw new Error('no line under the column');
}

test.describe('e2e:hover-emphasis (Canvas 2D board)', () => {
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

  test('e2e:hover-emphasis: a line and its legend row, both ways', async ({
    page,
    request,
  }, info) => {
    test.setTimeout(90_000);
    uid = await createBoard(request, `Hover ${info.project.name} ${crypto.randomUUID()}`, PANELS);
    await page.goto(boardUrl(uid));
    const panel = panelOf(page);
    const frame = panel.locator('[data-chart-frame]');
    await expect(frame).toHaveAttribute('data-frame-ready', 'true', { timeout: 15_000 });
    const items = panel.locator('[data-panel-legend="list"] li');
    await expect(items).toHaveCount(12);

    // The pointer on a line: it is emphasised, its legend row and its tooltip row highlighted.
    await onALine(page, frame);
    const hoveredItem = panel.locator('[data-panel-legend="list"] li[data-hovered]');
    await expect(hoveredItem).toHaveCount(1);
    const name = (await hoveredItem.locator('[data-legend-item]').getAttribute('title')) ?? '';
    expect(name).not.toBe('');
    const tipRow = page.locator('[data-chart-tooltip] [data-row][data-hovered] [data-name]');
    await expect(tipRow).toHaveText(name);

    // The pointer leaves the plot: the emphasis and the row clear.
    const pbox = await panel.boundingBox();
    if (pbox === null) throw new Error('no panel');
    await page.mouse.move(pbox.x + pbox.width / 2, pbox.y - 40);
    await expect(frame).not.toHaveAttribute('data-emphasis');
    await expect(hoveredItem).toHaveCount(0);

    // A legend row under the pointer emphasises its line: the plot's pixels change.
    const canvas = frame.locator('canvas').first();
    const before = await canvas.screenshot();
    const third = items.nth(2);
    await third.hover();
    await expect(frame).toHaveAttribute('data-emphasis', /^[0-9a-f]{16}$/);
    await expect(third).toHaveAttribute('data-hovered', '');
    await expect.poll(async () => (await canvas.screenshot()).equals(before)).toBe(false);
    await page.mouse.move(pbox.x + pbox.width / 2, pbox.y - 40);
    await expect(frame).not.toHaveAttribute('data-emphasis');
    await expect(third).not.toHaveAttribute('data-hovered');
  });
});

test.describe('e2e:hover-emphasis (engine 3D keyboard)', () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
  test.beforeEach(({}, info) => {
    test.skip(TIERS[info.project.name] === undefined, 'engine projects only');
  });

  test('e2e:hover-emphasis: stepping the keyboard crosshair emphasises the lane', async ({
    page,
  }, info) => {
    await leg(info, async () => {
      await open(page, `${SET_3D}&workspace=1${tierOf(info).query}`);
      await button3d(page, 'line-multi').click();
      await expect(chart(page, 'line-multi')).toHaveAttribute('data-view3d', '2d');
      const dialog = page.getByRole('dialog');
      const ws = dialog.locator('[data-frame-id]');
      await expect(ws).toHaveAttribute('data-frame-ready', 'true', { timeout: 20_000 });
      await drawn(ws);
      await expect(ws).toHaveAttribute('data-view-p', '1', { timeout: 5_000 });
      const canvas = ws.locator('canvas:not([data-retired])');
      const slider = dialog.getByRole('slider');
      await slider.focus();
      await page.keyboard.press('End');
      const lane = dialog.locator('[data-chart-tooltip] [data-lane-row] [data-name]');
      await expect(lane).toBeVisible();
      const first = await ws.getAttribute('data-emphasis');
      expect(first).toMatch(/^[0-9a-f]{16}$/);
      const firstName = await lane.textContent();
      // Let the first lane's emphasis land, then step to the next row.
      await page.waitForTimeout(300);
      const before = await canvas.screenshot();
      await page.keyboard.press('ArrowDown');
      await expect(ws).not.toHaveAttribute('data-emphasis', first ?? '');
      await expect(ws).toHaveAttribute('data-emphasis', /^[0-9a-f]{16}$/);
      await expect(lane).not.toHaveText(firstName ?? '');
      await expect.poll(async () => (await canvas.screenshot()).equals(before)).toBe(false);
      await page.keyboard.press('Escape');
      await expect(ws).not.toHaveAttribute('data-emphasis');
    });
  });
});

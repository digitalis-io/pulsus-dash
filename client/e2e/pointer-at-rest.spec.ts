/**
 * `e2e:pointer-at-rest` (VIZ-057): a pointer that doesn't move gets its tooltip on a board, where the loading cover lies
 * over the canvas until the chart is drawn: put there while the data is on its way, or left there over a reload. None
 * where it has left or something else lies over the chart. On Canvas 2D in the main suite, on the engine in its projects.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { TIERS, leg, tierOf } from './engine.ts';

test.skip(PREVIEW, NEEDS_BFF);
test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

let uid: string | null = null;
test.afterEach(async ({ request }) => {
  await deleteBoard(request, uid);
  uid = null;
});

const chart = (page: Page): Locator => page.locator('[data-panel] [data-chart-frame]');
const tooltip = (page: Page): Locator => chart(page).locator('[data-chart-tooltip]');

/** The board, its data held back until `go`; the middle of its panel, where the chart will be. */
async function held(page: Page, engine: string) {
  // The engine, if the page is to draw on it, boots meanwhile; the chart is there once its data is.
  let go = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    go = resolve;
  });
  await page.route('**/query/promql/range**', async (route) => {
    await gate;
    await route.continue();
  });
  const at = (ms: string) => encodeURIComponent(`2026-01-01T${ms}:00.000Z`);
  await page.goto(
    `/t/demo/board/${uid ?? ''}?from=${at('00:00')}&to=${at('01:00')}&refresh=off${engine}`,
  );
  const panel = page.locator('[data-panel]');
  await expect(panel.getByRole('heading', { name: 'Hosts' })).toBeVisible();
  const box = await panel.boundingBox();
  if (box === null) throw new Error('no panel');
  return { go, x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

const isDrawn = (page: Page): Promise<void> =>
  expect(chart(page)).toHaveAttribute('data-frame-ready', 'true', { timeout: 30_000 });

test.beforeEach(async ({ request }, info) => {
  uid = await createBoard(request, `At rest ${info.project.name} ${crypto.randomUUID()}`, [
    {
      id: 'p-1',
      title: 'Hosts',
      text: 'tooltip_three',
      grid: [0, 0, 12, 8],
      vis: { kind: 'line', legendFormat: '{{host}}', legend: { mode: 'list' } },
    },
  ]);
});

const engineOf = (project: string): boolean => TIERS[project] !== undefined;

test('e2e:pointer-at-rest: under the cover while the chart loads, and over a reload', async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  await leg(info, async () => {
    const tier = engineOf(info.project.name) ? tierOf(info) : null;
    const { go, x, y } = await held(page, tier?.query ?? '');
    await page.mouse.move(x, y);
    await expect(page.locator('[data-frame-ready="true"]')).toHaveCount(0);
    go();
    await isDrawn(page);
    await expect(tooltip(page)).toBeVisible();
    await expect(chart(page).locator('canvas:not([data-retired])')).toHaveAttribute(
      'data-engine',
      tier?.engine ?? 'canvas2d',
    );
    await page.reload();
    await isDrawn(page);
    await expect(tooltip(page)).toBeVisible();
    await page.mouse.move(5, 5);
    await expect(tooltip(page)).toBeHidden();
    await page.reload();
    await isDrawn(page);
    await page.waitForTimeout(1_000);
    await expect(tooltip(page)).toBeHidden();
  });
});

test('e2e:pointer-at-rest: none where it has left, or a dialog lies over the chart', async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  await leg(info, async () => {
    const engine = engineOf(info.project.name) ? tierOf(info).query : '';
    for (const how of ['left', 'dialog'] as const) {
      const { go, x, y } = await held(page, engine);
      await page.mouse.move(x, y);
      if (how === 'left') await page.mouse.move(5, 5);
      else
        await page.evaluate(() => {
          const d = document.createElement('dialog');
          Object.assign(d.style, { width: '90vw', height: '90vh' });
          document.body.append(d);
          d.showModal();
        });
      go();
      await isDrawn(page);
      await page.waitForTimeout(1_000);
      await expect(tooltip(page), how).toBeHidden();
      await page.unrouteAll();
    }
  });
});

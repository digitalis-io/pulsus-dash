/**
 * `golden:stat-wall` (#423; T22-004, ADR-0097): small stats of many series. Walls whose cells have glyphs and, smaller, marks
 * by the shape of their state; a wall in `none`, with values, a problem and series without a value; and names in the
 * place of values. In the dark and the light theme, and in greyscale. Chromium only (pixel goldens, T05-005).
 */
import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard, type PanelInput } from './boardApi.ts';
import { boardUrl, panel } from './legendBeside.ts';
import { answerValues, UP_DOWN } from './mappedBoard.ts';

const named = (n: number, of: (i: number) => number | null): Record<string, number | null> =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [`probe-${String(i).padStart(3, '0')}`, of(i)]),
  );
const LOAD = (i: number): number => [96, 86, 76, 40][i % 17] ?? 20 + (i % 40);
const ANSWERS = {
  load: named(102, LOAD),
  few: named(24, LOAD),
  versions: named(60, (i) => (i % 13 === 4 ? null : i === 20 ? 0 : 2)),
  names: named(12, (i) => (i === 5 ? 0 : 1)),
};
const STEPS = {
  direction: 'above',
  steps: [
    { value: 75, state: 'watch', label: '' },
    { value: 85, state: 'degraded', label: '' },
    { value: 95, state: 'failing', label: '' },
  ],
};
const stat = (
  id: string,
  title: string,
  text: string,
  grid: readonly [number, number, number, number],
  vis: Record<string, unknown>,
) =>
  ({
    id,
    title,
    text,
    grid,
    vis: { kind: 'stat', legendFormat: '{{service}}', ...vis },
  }) as unknown as PanelInput;
const DOWN = { fields: { defaults: { mappings: UP_DOWN } } };
const PANELS: readonly PanelInput[] = [
  stat('p-1', 'Small', 'load', [0, 0, 2, 2], { unit: { id: 'percent' }, thresholds: STEPS }),
  stat('p-2', 'Glyphs', 'few', [2, 0, 2, 2], { unit: { id: 'percent' }, thresholds: STEPS }),
  stat('p-3', 'Neutral', 'versions', [4, 0, 2, 2], { options: { colourMode: 'none' }, ...DOWN }),
  stat('p-4', 'Names', 'names', [6, 0, 5, 3], { options: { textMode: 'name' }, ...DOWN }),
];

test.describe('golden:stat-wall (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('golden:stat-wall', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    await answerValues(page, ANSWERS);
    uid = await createBoard(request, `G12 ${info.project.name} ${crypto.randomUUID()}`, PANELS);
    await page.goto(boardUrl(uid));
    await expect(page.locator('[data-panel] [data-frame-ready="true"]')).toHaveCount(4, {
      timeout: 15_000,
    });
    await page.mouse.move(2, 2);
    for (const theme of ['dark', 'light', 'greyscale'] as const) {
      await page.evaluate((t) => {
        document.documentElement.dataset['theme'] = t === 'light' ? 'light' : 'dark';
        for (const x of document.querySelectorAll<HTMLElement>('[data-panel]'))
          x.style.filter = t === 'greyscale' ? 'grayscale(1)' : '';
      }, theme);
      await page.waitForTimeout(500);
      for (const title of ['Small', 'Glyphs', 'Neutral', 'Names'])
        await expect(panel(page, title)).toHaveScreenshot(
          `stat-wall-${title.toLowerCase()}-${theme}.png`,
        );
    }
  });
});

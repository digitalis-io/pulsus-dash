/**
 * `golden:legend-beside` (#888 part D3; T22-019): a legend table and a list at the right of their charts, 200 series
 * with names of 80 characters (50 rows), thresholds on the values, a stored sort; in the dark and the light theme.
 * Chromium only (pixel goldens, T05-005).
 */
import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { answerWith, boardUrl, drawn, panel } from './legendBeside.ts';

const NAMES = Array.from({ length: 200 }, (_, i) =>
  `${String(i).padStart(3, '0')}-checkout-worker-`.padEnd(80, 'abcdefghij'),
);
const THRESHOLDS = {
  direction: 'above',
  steps: [
    { value: 300, state: 'watch', label: '' },
    { value: 500, state: 'failing', label: '' },
  ],
};

test.describe('golden:legend-beside (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('golden:legend-beside', async ({ page, request }, info) => {
    test.setTimeout(90_000);
    await answerWith(page, () => ({ names: NAMES, scale: 1 }));
    const vis = { kind: 'line', legendFormat: '{{pod}}', unit: { id: 'milliseconds' } };
    const at = { placement: 'right', sort: { by: 'max', order: 'desc' } };
    uid = await createBoard(request, `G9 ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Table',
        text: 'one',
        grid: [0, 0, 6, 6],
        vis: {
          ...vis,
          thresholds: THRESHOLDS,
          legend: { mode: 'table', ...at, columns: ['last'] },
        },
      },
      {
        id: 'p-2',
        title: 'List',
        text: 'two',
        grid: [6, 0, 6, 6],
        vis: { ...vis, legend: { mode: 'list', ...at } },
      },
    ]);
    await page.goto(boardUrl(uid));
    await drawn(page, 2);
    await page.mouse.move(2, 2);
    for (const theme of ['dark', 'light'] as const) {
      await page.evaluate((t) => {
        document.documentElement.dataset['theme'] = t;
      }, theme);
      await page.waitForTimeout(500);
      for (const [title, name] of [
        ['Table', 'table'],
        ['List', 'list'],
      ] as const)
        await expect(panel(page, title)).toHaveScreenshot(`legend-beside-${name}-${theme}.png`);
    }
  });
});

/**
 * `golden:series-colour` (#888 part D4; T28-004): colours of its own on a line with points beside bars, their list and
 * swatches in Edit mode with the picker open, a stat's tiles, bars and a pie, in the dark and the light theme.
 * Chromium only (pixel goldens, T05-005).
 */
import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { answerWith, boardUrl, drawn, panel } from './legendBeside.ts';

const own = (name: string, n: number, set: Record<string, unknown> = {}) => ({
  match: { by: 'name', name },
  set: { ...set, colour: { mode: 'fixed', token: `series-${String(n)}` } },
});
const NAMED = { legendFormat: '{{pod}}' };

test.describe('golden:series-colour (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('golden:series-colour', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    await answerWith(page, () => ({ names: ['checkout', 'cart', 'search'], scale: 1 }));
    uid = await createBoard(request, `G10 ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Line',
        text: 'one',
        grid: [0, 0, 6, 9],
        vis: {
          kind: 'line',
          ...NAMED,
          legend: { mode: 'list' },
          fields: {
            overrides: [
              own('checkout', 6, { style: { drawStyle: 'bars' } }),
              own('cart', 8, { style: { showPoints: 'always', lineStyle: 'dash' } }),
              own('search', 7),
            ],
          },
        },
      },
      {
        id: 'p-2',
        title: 'Tiles',
        text: 'two',
        grid: [6, 0, 6, 9],
        vis: {
          kind: 'stat',
          ...NAMED,
          options: { layout: 'grid', textMode: 'valueAndName' },
          fields: {
            defaults: { colour: { mode: 'fixed', token: 'series-5' } },
            overrides: [own('cart', 7)],
          },
        },
      },
      {
        id: 'p-3',
        title: 'Bars',
        text: 'three',
        grid: [0, 9, 6, 7],
        vis: { kind: 'barchart', ...NAMED, fields: { overrides: [own('cart', 2)] } },
      },
      {
        id: 'p-4',
        title: 'Slices',
        text: 'four',
        grid: [6, 9, 6, 7],
        vis: { kind: 'pie', ...NAMED, fields: { overrides: [own('cart', 4)] } },
      },
    ]);
    await page.goto(boardUrl(uid));
    await drawn(page, 4);
    const both = async (shoot: (theme: string) => Promise<void>): Promise<void> => {
      for (const theme of ['dark', 'light'] as const) {
        await page.evaluate((t) => {
          document.documentElement.dataset['theme'] = t;
        }, theme);
        await page.waitForTimeout(500);
        await shoot(theme);
      }
    };
    await page.mouse.move(2, 2);
    await both(async (theme) => {
      for (const title of ['Line', 'Tiles', 'Bars', 'Slices'])
        await expect(panel(page, title)).toHaveScreenshot(
          `series-colour-${title.toLowerCase()}-${theme}.png`,
        );
    });
    await page.getByRole('button', { name: 'Edit board' }).click();
    await panel(page, 'Line').getByRole('button', { name: 'Colour of cart' }).click();
    const dialog = page.getByRole('dialog', { name: 'Colour of cart' });
    await expect(dialog.getByRole('radio', { name: 'Olive' })).toBeChecked();
    await page.mouse.move(2, 2);
    await both(async (theme) => {
      await expect(dialog).toHaveScreenshot(`series-colour-picker-${theme}.png`);
    });
  });
});

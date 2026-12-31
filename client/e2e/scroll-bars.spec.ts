/**
 * `e2e:scroll-bars` (VL-029): against the PulsusDB fake's BFF, a legend table with more rows than fit. Its scroll bar
 * takes the same room at all times; the thumb is drawn only while the pointer is over the table or the focus is in it;
 * the last rows fade until the table is at its end. The page keeps the room of its bar on a short page too.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { answerWith, boardUrl, drawn, panel } from './legendBeside.ts';

const BAR = 9;

// The browser of the tests hides scroll bars otherwise.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

/** How many different colours the bar of `area` has across its middle, along its whole length. */
async function colours(page: Page, area: Locator): Promise<number> {
  const box = await area.boundingBox();
  if (box === null) throw new Error('no area');
  const shot = await page.screenshot({
    clip: { x: box.x + box.width - BAR, y: box.y + 2, width: BAR, height: box.height - 4 },
  });
  return page.evaluate(
    async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      if (ctx === null) throw new Error('no context');
      ctx.drawImage(img, 0, 0);
      const { data } = ctx.getImageData(Math.floor(img.width / 2), 0, 1, img.height);
      const seen = new Set<number>();
      // Coarse: the panel's sheen is no thumb.
      for (let i = 0; i < data.length; i += 4) seen.add((data[i] ?? 0) >> 5);
      return seen.size;
    },
    `data:image/png;base64,${shot.toString('base64')}`,
  );
}

const room = (area: Locator): Promise<number[]> =>
  area.evaluate((el) => [
    (el as HTMLElement).offsetWidth - el.clientWidth,
    ...[...el.querySelectorAll('th')].map((h) => h.getBoundingClientRect().width),
  ]);
const fade = (area: Locator): Promise<number> =>
  area.evaluate((el) => parseFloat(getComputedStyle(el).getPropertyValue('--scroll-fade')));

test.describe('e2e:scroll-bars (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.beforeEach(async ({ page, request }) => {
    const names = Array.from({ length: 40 }, (_, i) => `worker-${String(i)}`);
    await answerWith(page, () => ({ names, scale: 1 }));
    uid = await createBoard(request, `Scroll bars ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Table',
        grid: [0, 0, 12, 8],
        text: 'load',
        vis: {
          kind: 'line',
          legendFormat: '{{pod}}',
          legend: { mode: 'table', placement: 'right', columns: ['last'] },
        },
      },
    ]);
  });
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('the thumb comes with the pointer and the focus, and moves nothing', async ({ page }) => {
    await page.goto(boardUrl(uid ?? ''));
    await drawn(page, 1);
    const area = panel(page, 'Table').locator('[data-panel-legend="table"] [data-scroll-fade]');
    await expect(area).toBeVisible();

    await page.mouse.move(2, 2);
    const rest = await room(area);
    expect(rest[0]).toBe(BAR);
    expect(await colours(page, area), 'at rest').toBe(1);

    await area.hover();
    await expect.poll(() => colours(page, area), 'under the pointer').toBeGreaterThan(1);
    expect(await room(area)).toEqual(rest);

    await page.mouse.move(2, 2);
    await expect.poll(() => colours(page, area), 'the pointer has left').toBe(1);
    await area.focus();
    await expect.poll(() => colours(page, area), 'the focus is in it').toBeGreaterThan(1);
    expect(await room(area)).toEqual(rest);
  });

  test('the last rows fade until the end is reached', async ({ page }) => {
    await page.goto(boardUrl(uid ?? ''));
    await drawn(page, 1);
    const area = panel(page, 'Table').locator('[data-panel-legend="table"] [data-scroll-fade]');
    await expect.poll(() => fade(area)).toBe(22);
    await area.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect.poll(() => fade(area)).toBe(0);
  });

  test('a short page is as wide as a long one', async ({ page }) => {
    await page.goto(boardUrl(uid ?? ''));
    await drawn(page, 1);
    const widths = (): Promise<number[]> =>
      page.evaluate(() => {
        const main = document.querySelector('main');
        return [main?.getBoundingClientRect().width ?? 0, document.documentElement.scrollHeight];
      });
    const short = await widths();
    expect(short[1]).toBe(900);
    await page.setViewportSize({ width: 1440, height: 420 });
    const long = await widths();
    expect(long[1]).toBeGreaterThan(420);
    expect(long[0]).toBe(short[0]);
  });
});

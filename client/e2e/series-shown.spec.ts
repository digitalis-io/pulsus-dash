/**
 * `e2e:series-shown` (VIZ-153, T07-044): how many of its series a chart shows, chosen in its head: on a board at once and for
 * oneself, as the panel's own setting for everybody, on a phone, and on the PromQL page with its address.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard } from './boardApi.ts';
import { open, searchOf } from './helpers.ts';
import { answerWith, boardUrl, drawn, panel } from './legendBeside.ts';

const PODS = Array.from({ length: 30 }, (_, i) => `pod-${String(i + 1).padStart(2, '0')}`);
const menuOf = (p: Locator | Page): Locator => p.getByRole('button', { name: /^Series shown/ });
async function choose(page: Page, of: Locator | Page, what: string): Promise<void> {
  await menuOf(of).click();
  await page.getByRole('menuitemradio', { name: what, exact: true }).click();
  // It fades away: the next one is opened after that.
  await expect(page.getByRole('menuitemradio')).toHaveCount(0);
}
/** The names in a legend below its chart. */
const names = (p: Locator): Promise<string[]> =>
  p
    .locator('[data-panel-legend] tr')
    .evaluateAll((rs) =>
      rs.flatMap(
        (r) => /pod-\d+|Other \(\d+\)|Highest|Average|Lowest/.exec(r.textContent)?.[0] ?? [],
      ),
    );

test.describe('e2e:series-shown on a board (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 1100 } });

  let uid: string | null = null;
  let asked: string[] = [];
  test.beforeEach(async ({ page, request }, info) => {
    asked = [];
    page.on('request', (r) => {
      if (r.url().includes('/query/promql/range')) asked.push(r.postData() ?? '');
    });
    await answerWith(page, () => {
      return { names: PODS, scale: 1 };
    });
    const legend = { mode: 'table' };
    uid = await createBoard(request, `Shown ${info.project.name} ${crypto.randomUUID()}`, [
      { id: 'p-1', title: 'Lines', text: 'a', grid: [0, 0, 6, 12], vis: { kind: 'line', legend } },
      { id: 'p-2', title: 'Bars', text: 'b', grid: [6, 0, 6, 12], vis: { kind: 'bars', legend } },
      {
        id: 'p-3',
        title: 'Range at first',
        text: 'c',
        grid: [0, 12, 6, 12],
        vis: { kind: 'line', legend, shown: 'range' },
      },
      {
        id: 'p-4',
        title: 'Up and down',
        text: 'd',
        grid: [6, 12, 2, 12],
        vis: {
          kind: 'line',
          legend,
          shown: 'top10',
          legendFormat: '{{pod}}',
          options: { stack: 'normal' },
          fields: {
            overrides: [
              {
                match: { by: 'regex', pattern: 'pod-[0-9][13579]' },
                set: { style: { transform: 'negativeY' } },
              },
            ],
          },
        },
      },
      {
        id: 'p-5',
        title: 'One column',
        description: 'What it is',
        text: 'e',
        grid: [8, 12, 1, 12],
        vis: { kind: 'line', legend },
      },
    ]);
    await page.goto(boardUrl(uid));
    await drawn(page, 5);
  });
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
  });

  test('e2e:series-shown: the highest and the range at once, and the total of a stack stays', async ({
    page,
    request,
  }) => {
    // The board reads ahead by itself some seconds after it is there.
    for (let n = -1; n !== asked.length;) {
      n = asked.length;
      await page.waitForTimeout(5000);
    }
    const before = [...asked];
    const lines = panel(page, 'Lines');
    await expect(menuOf(lines)).toHaveText('All 30');
    await choose(page, lines, 'Top 10');
    await expect(menuOf(lines)).toHaveAccessibleName(
      'Series shown in Lines: Top 10 of 30 by average',
    );
    await expect.poll(() => names(lines)).toEqual(PODS.slice(20));
    const bars = panel(page, 'Bars');
    await choose(page, bars, 'Top 20');
    await expect.poll(() => names(bars)).toEqual([...PODS.slice(10), 'Other (10)']);
    await expect
      .poll(() => names(panel(page, 'Range at first')))
      .toEqual(['Highest', 'Average', 'Lowest']);
    expect(asked).toEqual(before);
    // For oneself: neither the board nor the next visit has it.
    const saved = (await (await request.get(`${BOARDS_API}/${uid ?? ''}`)).json()) as {
      spec: { panels: { vis: { shown?: string } }[] };
    };
    expect(saved.spec.panels.map((p) => p.vis.shown)).toEqual([
      undefined,
      undefined,
      'range',
      'top10',
      undefined,
    ]);
    await page.reload();
    await drawn(page, 5);
    await expect(menuOf(lines)).toHaveText('All 30');
  });

  test('e2e:series-shown: the card of a range beside the pointer', async ({ page }) => {
    const p = panel(page, 'Range at first');
    await p.scrollIntoViewIfNeeded();
    const box = await p.locator('[data-chart-frame]').boundingBox();
    if (box === null) throw new Error('no chart');
    await page.mouse.move(box.x + box.width / 2, box.y + 60);
    await page.mouse.move(box.x + box.width / 2 + 5, box.y + 64, { steps: 3 });
    const card = p.locator('[data-chart-tooltip]');
    await expect(card.locator('[data-of]')).toHaveText('30 series');
    await expect(card.locator('[data-row] [data-name]')).toHaveText([
      'Highest',
      'Average',
      'Lowest',
    ]);
  });

  test('e2e:series-shown: a part for up and one for down, and a title that is read in a narrow panel', async ({
    page,
  }) => {
    const p = panel(page, 'Up and down');
    await p.scrollIntoViewIfNeeded();
    await expect(p.getByText('Other (10), mirrored')).toHaveCount(1);
    await expect(menuOf(p)).toHaveText('Top 10', { useInnerText: true });
    await expect(menuOf(p)).toHaveAccessibleName(/Top 10 of 30 by average$/);
    const isWhole = await p
      .getByRole('heading', { name: 'Up and down' })
      .evaluate((e) => e.scrollWidth <= e.clientWidth);
    expect(isWhole).toBe(true);
    // In the narrowest one the button is a sign, and as large as the other tools.
    const box = await menuOf(panel(page, 'One column')).boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(24);
  });

  test('e2e:series-shown: everybody’s choice is a setting of the panel, by keys', async ({
    page,
  }) => {
    await page.getByRole('button', { name: 'Edit board' }).click();
    await page.getByRole('button', { name: 'Panel menu: Lines' }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit panel' });
    const field = editor.getByRole('button', { name: /Series shown at first$/ });
    await field.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowUp');
    await expect(page.getByRole('option', { name: 'Top 100' })).toBeFocused();
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    await expect(field).toHaveAccessibleName(/^Top 10 /);
    await page.keyboard.press('ControlOrMeta+S');
    await expect(editor.getByRole('status', { name: 'Save status' })).toHaveText('Saved');
    await page.reload();
    await drawn(page, 5);
    await expect(menuOf(panel(page, 'Lines'))).toHaveAccessibleName(
      'Series shown in Lines: Top 10 of 30 by average',
    );
  });

  test('e2e:series-shown: the menu can be pressed on a phone', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    const lines = panel(page, 'Lines');
    await expect(lines.locator('[data-frame-ready="true"]')).toBeVisible();
    await expect(menuOf(lines)).toBeInViewport({ ratio: 1 });
    await choose(page, lines, 'Range');
    await expect(menuOf(lines)).toHaveText('Range of 30');
  });
});

test.describe('e2e:series-shown on the PromQL page', () => {
  test('the choice is in the address, and Back to it keeps it', async ({ page }) => {
    await open(page, '/t/demo/query/promql?from=now-1h&to=now&refresh=off&q=stub_wide');
    await expect(menuOf(page)).toHaveAccessibleName('Series shown: Top 50 of 412 by average');
    await choose(page, page, 'Range');
    await expect(page.getByRole('heading', { name: '412 series' })).toBeVisible();
    await expect.poll(() => searchOf(page)['shown']).toBe('range');
    await expect(page.getByRole('row', { name: /Average/ }).last()).toBeVisible();
    await page.reload();
    await expect(menuOf(page)).toHaveText('Range of 412');
    await choose(page, page, 'Top 10');
    await expect(page.getByRole('heading', { name: '10 of 412 series' })).toBeVisible();
  });
});

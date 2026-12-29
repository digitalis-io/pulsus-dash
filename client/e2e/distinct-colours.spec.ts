/**
 * `e2e:distinct-colours` (#888; T02-005, T22-004, ADR-0095): four series whose keys all ask for one colour are told apart
 * in the chart and its legend, on a line, bars over time, bars and slices, on the renderer of the build. Sorting, one
 * series alone, a refresh in another order and a reload change no colour.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard, type PanelInput } from './boardApi.ts';
import { answerWith, boardUrl, drawn, panel } from './legendBeside.ts';
import { hued, rowColour, token } from './seriesColour.ts';

const NAMES = ['sda', 'sdb', 'sdc', 'sdd'];
/** The tokens they come to: teal, the one that all ask for, and the next free ones. */
const TOKENS = ['--series-5', '--series-6', '--series-7', '--series-8'];
const one = (
  id: string,
  title: string,
  grid: [number, number, number, number],
  vis: NonNullable<PanelInput['vis']>,
): PanelInput => ({
  id,
  title,
  grid,
  text: `disk_${id.replace('-', '_')}`,
  vis: { legendFormat: '{{pod}}', ...vis },
});
const PANELS: PanelInput[] = [
  one('p-1', 'Line', [0, 0, 6, 9], {
    kind: 'line',
    options: { lineWidth: 3 },
    legend: { mode: 'table' },
  }),
  one('p-2', 'Over time', [6, 0, 6, 9], { kind: 'bars', legend: { mode: 'table' } }),
  one('p-3', 'Bars', [0, 9, 6, 6], { kind: 'barchart' }),
  one('p-4', 'Slices', [6, 9, 6, 6], { kind: 'pie', options: { pieStyle: 'clean' } }),
];

const inLegend = (p: Locator): Promise<string[]> =>
  Promise.all(NAMES.map((name) => rowColour(p, name)));

test.describe('e2e:distinct-colours (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 1100 } });

  let uid: string | null = null;
  let turned = false;
  /** One more, whose key goes before the others'. */
  let more = false;
  test.beforeEach(async ({ page, request }, info) => {
    turned = false;
    more = false;
    await answerWith(page, () => ({
      names: more ? ['nvme', ...NAMES] : NAMES,
      scale: turned ? 2 : 1,
      keyOf: (i) => `${(i + (more ? 0 : 1)).toString(16).padStart(15, '0')}4`,
      turned,
    }));
    uid = await createBoard(request, `Apart ${info.project.name} ${crypto.randomUUID()}`, PANELS);
    await page.goto(boardUrl(uid));
    await drawn(page, 4);
  });
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });
  const want = (page: Page): Promise<string[]> => Promise.all(TOKENS.map((t) => token(page, t)));

  test('each series has a colour of its own, on every kind', async ({ page }) => {
    const colours = await want(page);
    expect(new Set(colours).size).toBe(4);
    await page.mouse.move(2, 2);
    for (const title of ['Line', 'Over time', 'Bars', 'Slices'])
      for (const c of colours)
        await expect.poll(() => hued(page, panel(page, title), c), title).toBeGreaterThan(40);
    for (const title of ['Line', 'Over time'])
      expect(await inLegend(panel(page, title)), title).toEqual(colours);
  });

  test('a refresh that brings another series: the chart and its legend have the colours of the new set', async ({
    page,
  }) => {
    const before = await want(page);
    const after = [...before.slice(1), await token(page, '--series-1')];
    more = true;
    await page.getByRole('button', { name: 'Refresh now' }).click();
    for (const title of ['Line', 'Over time']) {
      const p = panel(page, title);
      await expect(p.locator('[data-row-button]').filter({ hasText: 'nvme' })).toBeVisible();
      await expect.poll(() => inLegend(p), title).toEqual(after);
      expect(await rowColour(p, 'nvme'), title).toBe(before[0]);
      await page.mouse.move(2, 2);
      for (const c of [...before, ...after])
        await expect.poll(() => hued(page, p, c), title).toBeGreaterThan(40);
    }
  });

  test('a sort, one alone, a refresh in another order and a reload change none', async ({
    page,
  }) => {
    const colours = await want(page);
    for (const title of ['Line', 'Over time']) {
      const p = panel(page, title);
      await p.getByRole('button', { name: /^Last/ }).click();
      expect(await inLegend(p), title).toEqual(colours);
      await p.locator('[data-row-button]').filter({ hasText: 'sdc' }).click();
      await page.mouse.move(2, 2);
      await expect.poll(() => hued(page, p, colours[0] ?? ''), title).toBeLessThan(20);
      expect(await hued(page, p, colours[2] ?? ''), title).toBeGreaterThan(40);
      await p.locator('[data-row-button]').filter({ hasText: 'sdc' }).click();
    }
    turned = true;
    const answered = page.waitForResponse((r) => r.url().includes('/query/promql/range'));
    await page.getByRole('button', { name: 'Refresh now' }).click();
    await answered;
    await drawn(page, 4);
    for (const title of ['Line', 'Over time'])
      expect(await inLegend(panel(page, title)), title).toEqual(colours);
    await page.reload();
    await drawn(page, 4);
    await page.mouse.move(2, 2);
    for (const title of ['Line', 'Over time'])
      expect(await inLegend(panel(page, title)), title).toEqual(colours);
    for (const c of colours)
      await expect.poll(() => hued(page, panel(page, 'Line'), c)).toBeGreaterThan(40);
  });
});

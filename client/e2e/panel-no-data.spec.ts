/**
 * `e2e:panel-no-data` (#888 A3a, VIZ-151) on the http-mode BFF with answers made here: a panel of
 * every kind through refreshes, with data, empty, empty again and with data. The body's box never
 * moves, an empty panel says "No data" until its chart is back, "Loading" never shows, and no empty
 * panel has a chart. In both themes, and at full screen.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { animationsDone, axeSerious, open, T } from './helpers.ts';
import { answerAll, KINDS, type Answers } from './noDataBoard.ts';

const TICK = 10_000;
/** A log panel with lines loads anew at each refresh, as before #888: it joins once it is empty. */
const LOGS = 'Logs';
const TITLES = KINDS.map((k) => k.title);

const panelOf = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

const states = (page: Page, state: string): Promise<void> =>
  expect
    .poll(
      () =>
        page.evaluate(
          (want) =>
            [...document.querySelectorAll<HTMLElement>('[data-panel]')]
              .filter((p) => p.dataset['panelState'] !== want)
              .map(
                (p) =>
                  `${p.querySelector('h3')?.textContent ?? ''}: ${p.dataset['panelState'] ?? ''}`,
              ),
          state,
        ),
      { timeout: 20_000 },
    )
    .toEqual([]);

/** Every frame from now on: where each panel's body is, and which panels show "Loading". */
async function watch(page: Page, but: readonly string[]): Promise<void> {
  await page.evaluate((skip) => {
    const w = window as unknown as { __boxes: Record<string, string[]>; __loading: string[] };
    w.__boxes = {};
    w.__loading = [];
    const tick = (): void => {
      for (const p of document.querySelectorAll<HTMLElement>('[data-panel]')) {
        const title = p.querySelector('h3')?.textContent ?? '';
        const body = p.children[1];
        if (body === undefined) continue;
        const r = body.getBoundingClientRect();
        const box = [r.x, r.y + window.scrollY, r.width, r.height].map(Math.round).join(' ');
        const seen = (w.__boxes[title] ??= []);
        if (!seen.includes(box)) seen.push(box);
        if (skip.includes(title) || w.__loading.includes(title)) continue;
        if (/Loading/.test((body as HTMLElement).innerText)) w.__loading.push(title);
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, but);
}

const seen = (page: Page): Promise<{ boxes: Record<string, string[]>; loading: string[] }> =>
  page.evaluate(() => {
    const w = window as unknown as { __boxes: Record<string, string[]>; __loading: string[] };
    return { boxes: w.__boxes, loading: w.__loading };
  });

let ticks = 0;
async function refresh(page: Page, answers: Answers, mode: Answers['mode']): Promise<void> {
  answers.mode = mode;
  ticks += 1;
  await page.clock.setFixedTime(T + ticks * TICK);
  const before = answers.answered;
  await page.getByRole('button', { name: 'Refresh now' }).click();
  await expect.poll(() => answers.answered - before).toBeGreaterThanOrEqual(TITLES.length);
}

test.describe('e2e:panel-no-data', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 1400 } });

  let uid: string | null = null;
  test.beforeEach(() => {
    ticks = 0;
  });
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`data, empty, empty, data by refresh, ${theme}`, async ({ page, request }) => {
      test.setTimeout(120_000);
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      const answers = await answerAll(page, 'data');
      uid = await createBoard(request, `No data ${crypto.randomUUID()}`, KINDS);
      await open(page, `/t/demo/board/${uid}?from=now-15m&to=now&refresh=off`);
      await expect(page.locator('[data-panel]')).toHaveCount(TITLES.length);
      await expect(page.locator('[data-panel-state="frame"]')).toHaveCount(TITLES.length - 1);
      await expect(panelOf(page, LOGS)).toHaveAttribute('data-panel-state', 'stream');
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.locator('[data-chart-pending]')).toHaveCount(0);
      // The map's renderer is a chunk of its own.
      await expect(panelOf(page, 'Map').locator('[data-geo-state="ok"]')).toBeVisible();

      await watch(page, [LOGS]);
      answers.delayMs = 400;
      await refresh(page, answers, 'empty');
      await states(page, 'noData');
      expect((await seen(page)).loading, 'data to empty').toEqual([]);

      // From here on the log panel is watched too.
      await watch(page, []);
      await refresh(page, answers, 'empty');
      await states(page, 'noData');
      for (const title of TITLES) {
        const p = panelOf(page, title);
        await expect(p.locator('[data-no-data]'), title).toBeVisible();
        await expect(p.locator('[data-no-data]'), title).toContainText(
          title === 'Own text' ? '0' : 'No data',
        );
        // The basemap stays under it; nothing else is drawn (a log list keeps its minimap, unseen).
        await expect(p.locator('canvas:visible'), title).toHaveCount(title === 'Map' ? 1 : 0);
        await expect(p.locator('[data-panel-legend]'), title).toHaveCount(0);
      }
      expect(await axeSerious(page)).toEqual([]);

      await refresh(page, answers, 'data');
      await expect(page.locator('[data-panel-state="frame"]')).toHaveCount(TITLES.length - 1);
      await expect(panelOf(page, LOGS).locator('[data-log-row]').first()).toBeVisible();
      await expect(page.locator('[data-no-data]')).toHaveCount(0);
      const { boxes, loading } = await seen(page);
      expect(loading, 'empty to data').toEqual([]);
      for (const title of TITLES) expect(boxes[title], `${title}: one box`).toHaveLength(1);
    });
  }

  test('low panels: "No data" in sight on each', async ({ page, request }) => {
    await answerAll(page, 'empty');
    const low = KINDS.map((k, i) => ({
      ...k,
      grid: [(i % 6) * 2, Math.floor(i / 6) * 2, 2, 2] as (typeof k)['grid'],
    }));
    uid = await createBoard(request, `No data ${crypto.randomUUID()}`, low);
    await open(page, `/t/demo/board/${uid}?from=now-15m&to=now&refresh=off`);
    await states(page, 'noData');
    for (const title of TITLES) {
      const text = panelOf(page, title).locator('[data-no-data] > p').first();
      const [box, card] = [await text.boundingBox(), await panelOf(page, title).boundingBox()];
      if (box === null || card === null) throw new Error(`${title}: not shown`);
      expect(box.height, title).toBeGreaterThan(10);
      expect(box.y + box.height, title).toBeLessThanOrEqual(card.y + card.height);
      const onTop = await text.evaluate((e) => {
        const r = e.getBoundingClientRect();
        const card = e.closest('[data-panel]');
        for (let p = e.parentElement; p !== null && p !== card; p = p.parentElement) {
          const c = p.getBoundingClientRect();
          const clips = getComputedStyle(p).overflowY !== 'visible';
          if (clips && (r.top < c.top - 1 || r.bottom > c.bottom + 1)) return false;
        }
        return getComputedStyle(e).visibility === 'visible';
      });
      expect(onTop, `${title}: not cut`).toBe(true);
    }
  });

  test('full screen, and another range', async ({ page, request }) => {
    const answers = await answerAll(page, 'empty');
    uid = await createBoard(request, `No data ${crypto.randomUUID()}`, KINDS.slice(0, 3));
    await open(page, `/t/demo/board/${uid}?from=now-15m&to=now&refresh=off`);
    const line = panelOf(page, 'Line');
    await expect(line).toHaveAttribute('data-panel-state', 'noData');
    await line.hover();
    await page.getByRole('button', { name: 'Full screen: Line' }).click();
    const said = page.getByRole('dialog').locator('[data-no-data]');
    await expect(said).toHaveText('No dataNothing in this time range');
    await animationsDone(page);
    const [box, dialog] = [await said.boundingBox(), await page.getByRole('dialog').boundingBox()];
    if (box === null || dialog === null) throw new Error('not shown');
    expect(Math.abs(box.x + box.width / 2 - (dialog.x + dialog.width / 2))).toBeLessThan(2);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // Nobody has answered for the new range yet: a week is nothing the page holds or asked ahead.
    answers.delayMs = 1_500;
    await page.getByRole('radio', { name: /Last 7 days/ }).click();
    await expect(line).toHaveAttribute('data-panel-state', 'loading');
    await expect(line.locator('[data-no-data]')).toHaveCount(0);
    await expect(line).toHaveAttribute('data-panel-state', 'noData');
  });
});

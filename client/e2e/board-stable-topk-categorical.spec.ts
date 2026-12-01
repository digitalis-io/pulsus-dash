/**
 * e2e:board-stable-topk-categorical (#549; SRF-079) against the PulsusDB fake through the http-mode
 * BFF: a bar chart of `topk(3, cat_cpu)` over 6 h, where the per-step top three changes, shows
 * exactly three bars, the three highest last values (its reducer, `last`), and says so; a pie of
 * the same query with the `mean` reducer shows the three highest means. Per step, the text as
 * written answers six pods (`topk-cat-step`); the ranked run reads `cat_cpu` (`topk-cat-x`).
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { fakeRequests } from './fake.ts';

/** The window the transcripts were written on: 6 h from 2026-01-01T00:00Z. */
const T0 = Date.UTC(2026, 0, 1);
const SIX = 6 * 3_600_000;
const Q = 'topk(3, cat_cpu)';
const iso = (ms: number): string => encodeURIComponent(new Date(ms).toISOString());
const WIN = `from=${iso(T0)}&to=${iso(T0 + SIX)}&refresh=off`;

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

/** The pods the panel's listbox names, sorted. */
async function shown(p: Locator): Promise<string[]> {
  const texts = await p.getByRole('listbox').getByRole('option').allTextContents();
  return texts.map((s) => /q\d\d/.exec(s)?.[0] ?? s).sort();
}

test.describe('e2e:board-stable-topk-categorical (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 1000 } });

  test('e2e:board-stable-topk-categorical', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    let uid: string | null = null;
    try {
      uid = await createBoard(request, `Top cat ${info.project.name} ${crypto.randomUUID()}`, [
        { id: 'p-1', title: 'Top bars', text: Q, grid: [0, 0, 6, 10], vis: { kind: 'barchart' } },
        {
          id: 'p-2',
          title: 'Top pie',
          text: Q,
          grid: [6, 0, 6, 10],
          vis: { kind: 'pie', options: { reducer: 'mean' } },
        },
      ]);
      await page.goto(`/t/demo/board/${uid}?${WIN}`);
      const bars = panel(page, 'Top bars');
      const pie = panel(page, 'Top pie');
      await expect(bars).toHaveAttribute('data-panel-vis', 'barchart');
      await expect(pie).toHaveAttribute('data-panel-vis', 'pie');

      // The bar chart reduces by last: one set of three, the highest last values.
      await expect.poll(() => shown(bars)).toEqual(['q01', 'q02', 'q03']);
      await expect(bars.locator('[data-rank-note]')).toHaveText('Top 3 by last value');
      // The pie reduces by mean: the three that led for a third of the range each.
      await expect.poll(() => shown(pie)).toEqual(['q04', 'q05', 'q06']);
      await expect(pie.locator('[data-rank-note]')).toHaveText('Top 3 by mean over the range');

      // The ranked run read the inner expression; the text as written was never sent.
      expect(
        (await fakeRequests(request, { path: '/api/v1/query_range', query: 'cat_cpu' })).length,
      ).toBeGreaterThan(0);
      expect((await fakeRequests(request, { path: '/api/v1/query_range', query: Q })).length).toBe(
        0,
      );
    } finally {
      await deleteBoard(request, uid);
    }
  });
});

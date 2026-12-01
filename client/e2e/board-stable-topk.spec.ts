/**
 * e2e:board-stable-topk (#543; SRF-079 AC 1–3) against the PulsusDB fake through the http-mode BFF:
 * a line panel's `topk(10, pods_cpu)` over 6 h shows one set, the ten pods with the highest mean,
 * and says so; Per step in the editor runs the text as written (twenty pods over the range, no
 * note) and is saved; Explore ranks the same query and shows the note. The transcripts
 * `topk-pods-x` and `topk-pods-step` are the ones `itest:stable-topk` replays.
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard } from './boardApi.ts';
import { fakeRequests } from './fake.ts';

/** The window the transcripts were written on: 6 h from 2026-01-01T00:00Z. */
const T0 = Date.UTC(2026, 0, 1);
const SIX = 6 * 3_600_000;
const Q = 'topk(10, pods_cpu)';
const iso = (ms: number): string => encodeURIComponent(new Date(ms).toISOString());
const WIN = `from=${iso(T0)}&to=${iso(T0 + SIX)}&refresh=off`;

const panel = (page: Page, title: string) =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

/** The pods named by the legend table's rows, in order. */
async function legendRows(page: Page, title: string): Promise<string[]> {
  const rows = panel(page, title).locator('[data-panel-legend="table"] tr');
  const texts = await rows.evaluateAll((rs) =>
    rs.filter((r) => r.querySelector('td') !== null).map((r) => r.textContent),
  );
  return texts.map((n) => /p\d\d/.exec(n)?.[0] ?? n);
}

const pods = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, i) => `p${String(from + i).padStart(2, '0')}`);

test.describe('e2e:board-stable-topk (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 1000 } });

  test('e2e:board-stable-topk', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    let uid: string | null = null;
    try {
      uid = await createBoard(request, `Top ${info.project.name} ${crypto.randomUUID()}`, [
        { id: 'p-1', title: 'Top pods', text: Q, grid: [0, 0, 12, 12], vis: { kind: 'line' } },
      ]);
      await page.goto(`/t/demo/board/${uid}?${WIN}`);
      const top = panel(page, 'Top pods');
      await expect(top).toHaveAttribute('data-panel-state', 'frame');
      // AC 1: one set over the range, the ten highest means; AC 2: the note says so.
      await expect(top.locator('[data-rank-note]')).toHaveText('Top 10 by mean over the range');
      await expect.poll(() => legendRows(page, 'Top pods')).toEqual(pods(1, 10));
      expect(
        (await fakeRequests(request, { path: '/api/v1/query_range', query: 'pods_cpu' })).length,
      ).toBeGreaterThan(0);

      // AC 3: Per step runs the text as written: every pod that was in a step's top ten; saved.
      await page.getByRole('button', { name: 'Edit board' }).click();
      await expect(page.getByRole('button', { name: 'Save' })).toBeVisible();
      await page.getByRole('button', { name: 'Panel menu: Top pods' }).click();
      await page.getByRole('menuitem', { name: 'Edit panel' }).click();
      const editor = page.getByRole('dialog', { name: 'Edit panel' });
      await editor.getByRole('button', { name: /Rank series by$/ }).click();
      await page.getByRole('option', { name: 'Per step (raw PromQL)' }).click();
      await page.keyboard.press('ControlOrMeta+S');
      await expect(editor.getByRole('status', { name: 'Save status' })).toHaveText('Saved');
      await editor.getByRole('button', { name: 'Done' }).click();
      await expect(editor).toBeHidden();
      await expect
        .poll(
          async () =>
            (await fakeRequests(request, { path: '/api/v1/query_range', query: Q })).length,
        )
        .toBeGreaterThan(0);
      await expect(top.locator('[data-rank-note]')).toHaveCount(0);
      await expect.poll(async () => (await legendRows(page, 'Top pods')).length).toBe(20);
      await page.reload();
      await expect(top).toHaveAttribute('data-panel-state', 'frame');
      const saved = await request.get(`${BOARDS_API}/${uid}`);
      const spec = ((await saved.json()) as { spec: { panels: { query: { rankBy?: string } }[] } })
        .spec;
      expect(spec.panels[0]?.query.rankBy).toBe('step');

      // Explore ranks the same query by default, with the same note.
      await page.goto(`/t/demo/explore/metrics?${WIN}&q=${encodeURIComponent(Q)}`);
      await expect(page.locator('[data-rank-note]')).toHaveText('Top 10 by mean over the range');
    } finally {
      await deleteBoard(request, uid);
    }
  });
});

/**
 * `e2e:create-alert-from-inspector` (#527 §5; ALR-010, T25-015): the Inspector's Create alert. On a
 * board, a point of ref B (ref A answers no series) opens the panel's alert window on ref B with the
 * threshold over the series' values; Save with nothing typed makes the rule, and the panel lists
 * it. On Explore, a point opens the rule editor with the query, the value and the same window.
 * Chromium only (`chromiumOnly`).
 */
import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import {
  aside,
  boardUrl,
  e,
  heading,
  inspectP,
  iso,
  K_FROM,
  K_TO,
  P99,
  P_T,
  panel,
} from './inspectorBoards.ts';
import { deleteRules, presetOwnerTeam, rulesTitled } from './alertAuthoring.ts';

test.describe('e2e:create-alert-from-inspector', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  test('board: ref B, its value, saved with nothing typed, listed', async ({ page, request }) => {
    test.setTimeout(120_000);
    const title = 'p99 latency';
    let board: string | null = null;
    const made: string[] = [];
    try {
      board = await createBoard(request, `Inspector alert ${crypto.randomUUID()}`, [
        {
          id: 'p1',
          title,
          text: '',
          grid: [0, 0, 6, 8],
          queries: [
            { ref: 'A', lang: 'promql', text: 'empty_metric_527' },
            { ref: 'B', lang: 'promql', text: P99 },
          ],
          vis: { kind: 'line' },
        },
      ]);
      const before = new Set((await rulesTitled(request, title)).map((r) => r.uid));
      await presetOwnerTeam(page);
      await page.goto(boardUrl(board, K_FROM, K_TO));
      await page.locator('html[data-shell-ready="true"]').waitFor();
      await inspectP(page);
      await aside(page).getByRole('button', { name: 'Create alert' }).click();
      const dialog = page.getByRole('dialog', { name: `New alert · ${title}` });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('button', { name: /Condition query/ })).toContainText('B');
      const value = dialog.getByRole('textbox', { name: 'Threshold value' });
      await expect(value).not.toHaveValue('');
      const shown = Number(await value.inputValue());
      await dialog.getByRole('button', { name: /^Save rule/ }).click();
      await expect(dialog).toBeHidden();
      const rules = (await rulesTitled(request, title)).filter(
        (r) => !before.has(r.uid) && r.spec.links?.[0]?.board === board,
      );
      made.push(...rules.map((r) => r.uid));
      expect(rules).toHaveLength(1);
      expect(rules[0]?.spec.condition).toMatchObject({ ref: 'B', op: 'above', value: shown });
      expect(rules[0]?.spec.queries.map((q) => q.ref)).toEqual(['B']);
      await expect(panel(page, 'p1').getByRole('button', { name: /^Alerts: / })).toBeVisible();
    } finally {
      await deleteRules(request, made);
      await deleteBoard(request, board);
    }
  });

  test('Explore: the query, the value and the window', async ({ page }) => {
    test.setTimeout(120_000);
    const search = `from=${e(iso(K_FROM))}&to=${e(iso(K_TO))}&refresh=off`;
    await page.goto(`/t/demo/explore/metrics?${search}&q=${e(P99)}&vis=line`);
    const frame = page.locator('[data-chart-frame][data-frame-ready="true"]');
    await frame.waitFor();
    await expect(async () => {
      const box = await frame.boundingBox();
      const [px = 0, py = 0, pw = 0, ph = 0] =
        (await frame.getAttribute('data-plot'))?.split(',').map(Number) ?? [];
      if (box === null) throw new Error('no Explore chart');
      const x = Math.round(box.x + px + ((P_T - K_FROM) / (K_TO - K_FROM)) * pw);
      for (const dx of [0, 1, -1, 2, -2]) {
        await page.mouse.click(x + dx, box.y + py + 0.12 * ph);
        if ((await aside(page).count()) > 0) break;
      }
      await expect(heading(page)).toHaveText('Query result', { timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    await aside(page).getByRole('button', { name: 'Create alert' }).click();
    await expect(page).toHaveURL(/\/alerts\/rules\/new\?/);
    const url = new URL(page.url());
    expect(url.searchParams.get('from')).toBe(iso(K_FROM));
    expect(url.searchParams.get('to')).toBe(iso(K_TO));
    expect(page.url()).not.toContain('histogram_quantile');
    await expect(page.getByRole('textbox', { name: 'Query A' })).toHaveValue(P99);
    await expect(page.getByRole('textbox', { name: 'Threshold value' })).not.toHaveValue('');
    await expect(page.getByRole('checkbox', { name: /^Only this series: / })).not.toBeChecked();
  });
});

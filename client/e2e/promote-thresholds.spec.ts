/**
 * `e2e:promote-thresholds` (#527 §5; ALR-090): Promote thresholds to alerts… on a percent panel
 * with a watch step at 80 and a failing step at 95 makes one SEV1 rule, "CPU · failing above 95 %",
 * through `rules/batch`. Changing the panel's thresholds afterwards changes no rule (95 stays) and
 * shows no drift (#674 computes it). Chromium only (`chromiumOnly`).
 */
import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard, panelSpec, type PanelInput } from './boardApi.ts';
import { deleteRules, presetOwnerTeam, rulesTitled } from './alertAuthoring.ts';

const FROM = Date.UTC(2026, 0, 1, 0, 0);
const TO = Date.UTC(2026, 0, 1, 1, 0);
const WINDOW = `from=${encodeURIComponent(new Date(FROM).toISOString())}&to=${encodeURIComponent(new Date(TO).toISOString())}&refresh=off`;

const cpu = (watch: number): PanelInput => ({
  id: 'p-1',
  title: 'CPU',
  text: 'queries_select_rate',
  grid: [0, 0, 8, 12],
  vis: {
    kind: 'line',
    unit: { id: 'percent' },
    thresholds: {
      direction: 'above',
      steps: [
        { value: watch, state: 'watch', label: '' },
        { value: 95, state: 'failing', label: '' },
      ],
    },
  },
});

test.describe('e2e:promote-thresholds', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  test('one SEV1 rule; later threshold edits change no rule', async ({ page, request }) => {
    test.setTimeout(120_000);
    const boardTitle = `Promote ${crypto.randomUUID()}`;
    let board: string | null = null;
    const made: string[] = [];
    try {
      board = await createBoard(request, boardTitle, [cpu(80)]);
      const before = new Set(
        (await rulesTitled(request, 'CPU · failing above 95 %')).map((r) => r.uid),
      );
      await presetOwnerTeam(page);
      await page.goto(`/t/demo/board/${board}?${WINDOW}`);
      await page.locator('html[data-shell-ready="true"]').waitFor();
      const p = page.locator('[data-panel-id="p-1"]');
      await expect(p.locator('[data-chart-frame][data-frame-ready="true"]')).toBeVisible();
      await p.getByRole('button', { name: 'Panel menu: CPU' }).click();
      await page.getByRole('menuitem', { name: /^Promote thresholds to alerts…/ }).click();
      const dialog = page.getByRole('dialog', { name: 'Promote thresholds to alerts' });
      await expect(dialog.getByRole('checkbox')).toHaveCount(2);
      await expect(dialog.getByRole('checkbox').nth(0)).not.toBeChecked();
      await expect(dialog.getByRole('checkbox').nth(1)).toBeChecked();
      await dialog.getByRole('button', { name: 'Create alerts (1)' }).click();
      await expect(dialog).toBeHidden();

      const rules = (await rulesTitled(request, 'CPU · failing above 95 %')).filter(
        (r) => !before.has(r.uid) && r.spec.links?.[0]?.board === board,
      );
      made.push(...rules.map((r) => r.uid));
      expect(rules).toHaveLength(1);
      expect(rules[0]?.spec.severity).toBe('SEV1');
      expect(rules[0]?.spec.condition).toEqual({
        type: 'threshold',
        ref: 'A',
        op: 'above',
        value: 95,
      });

      // The panel's thresholds change: the rule keeps 95, and no drift shows.
      const head = await request.get(`${BOARDS_API}/${board}`);
      const { etag, spec } = (await head.json()) as { etag: string; spec: Record<string, unknown> };
      const saved = await request.put(`${BOARDS_API}/${board}`, {
        headers: { 'If-Match': `"${etag}"` },
        data: { spec: { ...spec, panels: [panelSpec(cpu(90))] } },
      });
      expect(saved.status()).toBe(200);
      await page.reload();
      const badge = page
        .locator('[data-panel-id="p-1"]')
        .getByRole('button', { name: /^Alerts: / });
      await expect(badge).toBeVisible();
      await expect(badge).not.toContainText('≠');
      const again = await rulesTitled(request, 'CPU · failing above 95 %');
      expect(again.find((r) => r.uid === rules[0]?.uid)?.spec.condition.value).toBe(95);
    } finally {
      await deleteRules(request, made);
      await deleteBoard(request, board);
    }
  });
});

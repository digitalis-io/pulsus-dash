/**
 * `e2e:panel-add-alert` (#527 §5; ALR-089): the panel menu's Add alert… on the http-mode BFF, its
 * Postgres and the PulsusDB fake, in the window of the `queries-*` transcripts. The rule keeps the
 * panel's refs A, B and C = A / B at the panel's run step and links the board version it was made
 * from; the panel's badge shows it without a reload. A create whose answer is lost is retried with
 * its key and makes one rule. An edited panel refuses Add alert with its reason. The window passes
 * axe in both themes. Chromium only (`chromiumOnly`).
 */
import { expect, test, type Route } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { covering } from './fake.ts';
import {
  axeBothThemes,
  boardVersion,
  deleteRules,
  presetOwnerTeam,
  RULES_API,
  rulesTitled,
} from './alertAuthoring.ts';

const FROM = Date.UTC(2026, 0, 1, 0, 0);
const TO = Date.UTC(2026, 0, 1, 1, 0);
const WINDOW = `from=${encodeURIComponent(new Date(FROM).toISOString())}&to=${encodeURIComponent(new Date(TO).toISOString())}&refresh=off`;

test.describe('e2e:panel-add-alert', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  test('Add alert: refs, run step, board version, a lost answer retried, unsaved refused', async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const title = `p99-latency ${crypto.randomUUID().slice(0, 8)}`;
    let board: string | null = null;
    const made: string[] = [];
    try {
      board = await createBoard(request, `Add alert ${crypto.randomUUID()}`, [
        {
          id: 'p-1',
          title,
          text: '',
          grid: [0, 0, 8, 12],
          queries: [
            { ref: 'A', lang: 'promql', text: 'queries_select_rate' },
            { ref: 'B', lang: 'promql', text: 'queries_insert_rate' },
            { ref: 'C', lang: 'expression', text: 'A / B' },
          ],
          vis: { kind: 'line' },
        },
      ]);
      const v = await boardVersion(request, board);
      await presetOwnerTeam(page);
      // The first create reaches the server, then its answer is lost.
      let posts = 0;
      await page.route(`**${RULES_API}`, async (route: Route) => {
        if (route.request().method() !== 'POST') return route.fallback();
        posts += 1;
        if (posts === 1) {
          await route.fetch();
          return route.abort('connectionreset');
        }
        return route.fallback();
      });
      await page.goto(`/t/demo/board/${board}?${WINDOW}`);
      await page.locator('html[data-shell-ready="true"]').waitFor();
      const p = page.locator('[data-panel-id="p-1"]');
      await expect(p.locator('[data-chart-frame][data-frame-ready="true"]')).toBeVisible();

      await p.getByRole('button', { name: `Panel menu: ${title}` }).click();
      await page.getByRole('menuitem', { name: /^Add alert…/ }).click();
      const dialog = page.getByRole('dialog', { name: `New alert · ${title}` });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('textbox', { name: 'Threshold value' })).not.toHaveValue('');
      await axeBothThemes(page);

      await dialog.getByRole('button', { name: /^Save rule/ }).click();
      await expect(
        dialog.getByText('No answer yet. Your changes are held until it is known.'),
      ).toBeVisible();
      await dialog.getByRole('button', { name: 'Retry', exact: true }).click();
      await expect(dialog).toBeHidden();
      expect(posts).toBe(2);

      const rules = await rulesTitled(request, title);
      made.push(...rules.map((r) => r.uid));
      expect(rules).toHaveLength(1);
      const [rule] = rules;
      const steps = new Set(rule?.spec.queries.map((q) => q.planStepMs));
      expect(rule?.spec.queries.map((q) => q.ref)).toEqual(['A', 'B', 'C']);
      expect(steps.size).toBe(1);
      const ran = await covering(request, FROM, TO, { query: 'queries_select_rate' });
      const runStep = Math.max(1000, Number(ran.at(-1)?.step ?? '0') * 1000);
      expect([...steps][0]).toBe(runStep);
      expect(rule?.spec.links?.[0]).toMatchObject({
        board,
        panel: 'p-1',
        refs: ['A', 'B', 'C'],
        origin: true,
        source: { boardVersion: v },
      });
      // The panel's badge, without a reload.
      await expect(p.getByRole('button', { name: /^Alerts: / })).toBeVisible();

      // An edited panel refuses Add alert until the board is saved.
      await page.getByRole('button', { name: 'Edit board' }).click();
      await p.getByRole('button', { name: `Panel menu: ${title}` }).click();
      await page.getByRole('menuitem', { name: 'Edit panel' }).click();
      const editor = page.getByRole('dialog', { name: 'Edit panel' });
      await editor.getByRole('textbox', { name: 'Title' }).fill(`${title} x`);
      await editor.getByRole('button', { name: 'Done' }).click();
      await p.getByRole('button', { name: `Panel menu: ${title} x` }).click();
      const off = page.getByRole('menuitem', { name: /^Add alert…/ });
      await expect(off).toHaveAttribute('aria-disabled', 'true');
      await expect(off).toContainText('Save the board first: an alert links to a saved panel');
    } finally {
      await deleteRules(request, made);
      await deleteBoard(request, board);
    }
  });
});

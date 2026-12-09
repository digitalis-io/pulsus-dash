/**
 * `e2e:alert-drawer-backtest`, part A (#527 §5; ALR-095): a rule linked to a board panel, edited
 * from the panel's alert list in the drawer: 1.8 saves the head as version n + 1 with its link, and
 * Esc closes the drawer with nothing saved. The backtest and the handle are #673. Chromium only
 * (`chromiumOnly`).
 */
import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { deleteRules, RULES_API, type WireRule } from './alertAuthoring.ts';

const FROM = Date.UTC(2026, 0, 1, 0, 0);
const TO = Date.UTC(2026, 0, 1, 1, 0);
const WINDOW = `from=${encodeURIComponent(new Date(FROM).toISOString())}&to=${encodeURIComponent(new Date(TO).toISOString())}&refresh=off`;

test.describe('e2e:alert-drawer-backtest (part A)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  test('1.8 saves n + 1; Esc saves nothing', async ({ page, request }) => {
    test.setTimeout(120_000);
    const title = `drawer ${crypto.randomUUID().slice(0, 8)}`;
    let board: string | null = null;
    let uid: string | null = null;
    try {
      board = await createBoard(request, `Drawer ${crypto.randomUUID()}`, [
        {
          id: 'p-1',
          title: 'Select rate',
          text: 'queries_select_rate',
          grid: [0, 0, 8, 12],
          vis: { kind: 'line' },
        },
      ]);
      const link = {
        board,
        panel: 'p-1',
        refs: ['A'],
        origin: true,
        source: { boardVersion: 1, queryHash: `sha256:${'ab'.repeat(32)}` },
      };
      const created = await request.post(RULES_API, {
        data: {
          spec: {
            title,
            ownerTeam: 'payments',
            kind: 'threshold',
            queries: [{ ref: 'A', lang: 'promql', text: 'queries_select_rate' }],
            condition: { type: 'threshold', ref: 'A', op: 'above', value: 1.5 },
            interval: '1m',
            for: '5m',
            severity: 'SEV2',
            links: [link],
          },
        },
      });
      expect(created.status()).toBe(201);
      const first = (await created.json()) as WireRule;
      uid = first.uid;
      const n = first.version;
      const head = async (): Promise<WireRule> =>
        (await (await request.get(`${RULES_API}/${uid ?? ''}`)).json()) as WireRule;

      await page.goto(`/t/demo/board/${board}?${WINDOW}`);
      await page.locator('html[data-shell-ready="true"]').waitFor();
      const p = page.locator('[data-panel-id="p-1"]');
      const edit = async () => {
        // The list from the panel menu (the badge may be animating while the rule errors).
        await p.getByRole('button', { name: 'Panel menu: Select rate' }).click();
        await page.getByRole('menuitem', { name: 'Alerts (1)' }).click();
        const list = page.getByRole('dialog', { name: 'Alerts: Select rate' });
        await list.getByRole('button', { name: 'Edit' }).click();
        const drawer = page.getByRole('dialog', { name: `Edit alert · ${title}` });
        await expect(drawer).toBeVisible();
        return drawer;
      };

      const drawer = await edit();
      const value = drawer.getByRole('textbox', { name: 'Threshold value' });
      await expect(value).toHaveValue('1.5');
      await value.fill('1.8');
      await drawer.getByRole('button', { name: /^Save rule/ }).click();
      await expect(drawer).toBeHidden();
      const saved = await head();
      expect(saved.version).toBe(n + 1);
      expect(saved.spec.condition.value).toBe(1.8);
      expect(saved.spec.links).toEqual([link]);

      const again = await edit();
      await expect(again.getByRole('textbox', { name: 'Threshold value' })).toHaveValue('1.8');
      await page.keyboard.press('Escape');
      await expect(again).toBeHidden();
      expect((await head()).version).toBe(n + 1);
    } finally {
      if (uid !== null) await deleteRules(request, [uid]);
      await deleteBoard(request, board);
    }
  });
});

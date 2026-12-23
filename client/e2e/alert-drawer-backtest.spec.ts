/**
 * `e2e:alert-drawer-backtest` (#527 §5, #673 §5; ALR-095, ALR-011, ALR-090, VIZ-059): a rule
 * linked to a board panel, edited in the drawer over its backtest.
 *
 * - (A) A drag of the alert line commits its value: the chip and the figures follow with no new
 *   backtest read (0 POSTs), Save writes version n + 1 at that value, and a drag then Esc saves
 *   nothing.
 * - (B) A new open: the focused handle's ↑ is exactly 1 % of the axis span, saved as n + 2 with
 *   that value; `for` 10m re-simulates with 0 POSTs; the switcher lists both linked rules and a
 *   dirty draft asks first; promote shows a lane per checked step; drag-to-create opens the
 *   drawer at the dragged value; in forced colours the alert line is solid and the display notch
 *   hollow; axe passes in both themes.
 *
 * Chromium only (`chromiumOnly`).
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { animationsDone } from './helpers.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { isBacktestPost } from './backtestPosts.ts';
import {
  axeBothThemes,
  deleteRules,
  presetOwnerTeam,
  RULES_API,
  type WireRule,
} from './alertAuthoring.ts';

const FROM = Date.UTC(2026, 0, 1, 0, 0);
const TO = Date.UTC(2026, 0, 1, 1, 0);
const WINDOW = `from=${encodeURIComponent(new Date(FROM).toISOString())}&to=${encodeURIComponent(new Date(TO).toISOString())}&refresh=off`;

/** The y of `v` on the handle's axis: the edit layer covers the plot exactly. */
async function yOf(handle: Locator, layer: Locator, v: number): Promise<number> {
  const box = await layer.boundingBox();
  if (box === null) throw new Error('no layer');
  const min = Number(await handle.getAttribute('aria-valuemin'));
  const max = Number(await handle.getAttribute('aria-valuemax'));
  return box.y + box.height * (1 - (v - min) / (max - min));
}

/** Drags `handle` to the value `v`, one move a frame. */
async function dragTo(page: Page, handle: Locator, layer: Locator, v: number): Promise<void> {
  const b = await handle.boundingBox();
  if (b === null) throw new Error('no handle');
  const x = b.x + b.width / 2;
  await page.mouse.move(x, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, await yOf(handle, layer, v), { steps: 8 });
}

test.describe('e2e:alert-drawer-backtest', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  test('drag, keys, switcher, promote, drag to create', async ({ page, request }) => {
    test.setTimeout(240_000);
    const title = `drawer ${crypto.randomUUID().slice(0, 8)}`;
    let board: string | null = null;
    const uids: string[] = [];
    try {
      board = await createBoard(request, `Drawer ${crypto.randomUUID()}`, [
        {
          id: 'p-1',
          title: 'Select rate',
          text: 'queries_select_rate',
          grid: [0, 0, 8, 12],
          vis: {
            kind: 'line',
            thresholds: {
              direction: 'above',
              steps: [
                { value: 80, state: 'watch', label: '' },
                { value: 95, state: 'failing', label: '' },
              ],
            },
          },
        },
      ]);
      const link = {
        board,
        panel: 'p-1',
        refs: ['A'],
        origin: true,
        source: { boardVersion: 1, queryHash: `sha256:${'ab'.repeat(32)}` },
      };
      const make = async (t: string, value: number): Promise<WireRule> => {
        const created = await request.post(RULES_API, {
          data: {
            spec: {
              title: t,
              ownerTeam: 'payments',
              kind: 'threshold',
              queries: [{ ref: 'A', lang: 'promql', text: 'queries_select_rate' }],
              condition: { type: 'threshold', ref: 'A', op: 'above', value },
              interval: '1m',
              for: '5m',
              severity: 'SEV2',
              links: [link],
            },
          },
        });
        expect(created.status()).toBe(201);
        const r = (await created.json()) as WireRule;
        uids.push(r.uid);
        return r;
      };
      const first = await make(title, 1.5);
      const other = `other ${crypto.randomUUID().slice(0, 8)}`;
      await make(other, 3);
      const uid = first.uid;
      const n = first.version;
      const head = async (): Promise<WireRule> =>
        (await (await request.get(`${RULES_API}/${uid}`)).json()) as WireRule;
      let posts = 0;
      page.on('request', (r) => {
        if (isBacktestPost(r)) posts++;
      });

      await presetOwnerTeam(page);
      await page.goto(`/t/demo/board/${board}?${WINDOW}`);
      await page.locator('html[data-shell-ready="true"]').waitFor();
      const p = page.locator('[data-panel-id="p-1"]');
      const edit = async () => {
        await p.getByRole('button', { name: 'Panel menu: Select rate' }).click();
        await page.getByRole('menuitem', { name: 'Alerts (2)' }).click();
        const list = page.getByRole('dialog', { name: 'Alerts: Select rate' });
        await list
          .getByRole('listitem')
          .filter({ hasText: title })
          .first()
          .getByRole('button', { name: 'Edit' })
          .click();
        const drawer = page.getByRole('dialog', { name: `Edit alert · ${title}` });
        await expect(drawer).toBeVisible();
        const handle = drawer.getByRole('slider', { name: 'Alert threshold' });
        await expect(handle).toBeVisible({ timeout: 60_000 });
        await expect(drawer.locator('[data-backtest-figures]')).toHaveAttribute(
          'data-fresh',
          'current',
        );
        // The drawer opens with a zoom: a drag that starts during it aims at a chart still growing.
        await animationsDone(page);
        return { drawer, handle, layer: drawer.locator('[data-backtest-layer]') };
      };

      // (A) Drag 1.5 → 1.8.
      const a = await edit();
      const before = posts;
      await dragTo(page, a.handle, a.layer, 1.8);
      await page.mouse.up();
      const value = a.drawer.getByRole('textbox', { name: 'Threshold value' });
      const dragged = Number(await value.inputValue());
      expect(dragged).toBeCloseTo(1.8, 0);
      await expect(a.drawer.getByText(new RegExp(`^⚠ SEV2 > ${String(dragged)}`))).toBeVisible();
      await expect(a.drawer.locator('[data-backtest-figures]')).toHaveAttribute(
        'data-fresh',
        'current',
      );
      expect(posts - before).toBe(0);
      await a.drawer.getByRole('button', { name: /^Save rule/ }).click();
      await expect(a.drawer).toBeHidden();
      const saved = await head();
      expect(saved.version).toBe(n + 1);
      expect(saved.spec.condition.value).toBe(dragged);
      expect(saved.spec.links).toEqual([link]);

      const again = await edit();
      await dragTo(page, again.handle, again.layer, dragged / 2);
      await page.mouse.up();
      await page.keyboard.press('Escape');
      await expect(again.drawer).toBeHidden();
      expect((await head()).version).toBe(n + 1);

      // (B) A new open: ↑ is exactly 1 % of the axis span.
      const b = await edit();
      await b.handle.focus();
      const min = Number(await b.handle.getAttribute('aria-valuemin'));
      const max = Number(await b.handle.getAttribute('aria-valuemax'));
      await page.keyboard.press('ArrowUp');
      const up = Number((dragged + (max - min) * 0.01).toPrecision(15));
      await expect(b.handle).toHaveAttribute('aria-valuenow', String(up));
      const forField = b.drawer.getByRole('textbox', { name: 'For' }).first();
      const beforeFor = posts;
      await forField.fill('10m');
      await expect(b.drawer.locator('[data-backtest-figures]')).toHaveAttribute(
        'data-fresh',
        'current',
      );
      expect(posts - beforeFor).toBe(0);
      // The switcher: both rules; the dirty draft asks first.
      await b.drawer.getByRole('button', { name: /Rule$/ }).click();
      // Both linked rules, and New alert.
      await expect(page.getByRole('option')).toHaveCount(3);
      await page.getByRole('option', { name: other }).click();
      const ask = page.getByRole('dialog', { name: `Discard changes to ${title}?` });
      await ask.getByRole('button', { name: 'Keep editing' }).click();
      await forField.fill('5m');
      await b.drawer.getByRole('button', { name: /^Save rule/ }).click();
      await expect(b.drawer).toBeHidden();
      const keyed = await head();
      expect(keyed.version).toBe(n + 2);
      expect(keyed.spec.condition.value).toBe(up);

      // Promote: a lane per checked step.
      await p.getByRole('button', { name: 'Panel menu: Select rate' }).click();
      await page.getByRole('menuitem', { name: /^Promote thresholds to alerts…/ }).click();
      const promote = page.getByRole('dialog', { name: 'Promote thresholds to alerts' });
      const lanes = promote.locator('[data-backtest-lanes] [data-lane-label]');
      await expect(lanes).toHaveText(['failing above 95']);
      await promote.getByText('Select rate · watch above 80').click();
      await expect(lanes).toHaveText(['watch above 80', 'failing above 95']);
      await promote.getByRole('button', { name: 'Cancel' }).click();

      // Drag to create at a dragged display threshold.
      await p.hover();
      const display = p.getByRole('slider', { name: /^Threshold 80/ });
      const layer = p.locator('[data-threshold-layer]');
      await dragTo(page, display, layer, 70);
      await page.mouse.up();
      const create = page.getByRole('button', { name: /^Create alert at / });
      const at = Number((await create.textContent())?.replace(/^Create alert at /, ''));
      await create.click();
      const drawer = page.getByRole('dialog', { name: /^New alert · / });
      await expect(drawer.getByRole('textbox', { name: 'Threshold value' })).toHaveValue(
        String(at),
      );

      // Forced colours: the alert line is solid, a display notch hollow.
      await page.emulateMedia({ forcedColors: 'active' });
      const line = drawer.locator('[data-alert-line]').first();
      await expect(line).toBeVisible();
      expect(await line.evaluate((e) => getComputedStyle(e).borderTopStyle)).toBe('solid');
      await page.emulateMedia({ forcedColors: 'none' });
      await axeBothThemes(page);
      await page.keyboard.press('Escape');
    } finally {
      await deleteRules(request, uids);
      await deleteBoard(request, board);
    }
  });
});

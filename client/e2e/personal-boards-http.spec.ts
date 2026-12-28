/**
 * `e2e:personal-boards-http` (#879, IA-029): Personal through the BFF and PostgreSQL: a board made there, a
 * move with a linked alert rule and its question, Undo, and an alert on a panel of a personal board.
 * Chromium only (`chromiumOnly`).
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { deleteRules, presetOwnerTeam, RULES_API } from './alertAuthoring.ts';
import { createBoard, deleteBoard, type PanelInput } from './boardApi.ts';
import { dragTo, item, menu, openTree, rowOf } from './boardTreeKit.ts';

const API = '/api/dash/v1';
const WINDOW = 'from=2026-01-01T00:00:00.000Z&to=2026-01-01T01:00:00.000Z&refresh=off';
const PANEL: PanelInput = {
  id: 'p1',
  title: 'Requests',
  text: 'queries_select_rate',
  grid: [0, 0, 12, 8],
};

test.describe('e2e:personal-boards-http', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  let uid: string | null = null;
  const rules: string[] = [];
  test.beforeEach(async ({ page }) => {
    await presetOwnerTeam(page);
  });
  test.afterEach(async ({ request }) => {
    await deleteRules(request, rules.splice(0));
    await deleteBoard(request, uid);
    uid = null;
  });

  const moveTo = async (page: Page, name: string, to: string): Promise<void> => {
    await rowOf(page, name).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Move to…' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('treeitem', { name: to, exact: true }).click();
    await dialog.getByRole('button', { name: 'Move', exact: true }).click();
  };
  const addAlert = async (page: Page): Promise<void> => {
    await page.getByRole('button', { name: 'Panel menu: Requests' }).click();
    await page.getByRole('menuitem', { name: /^Add alert…/ }).click();
  };
  /** Saves the rule in the open window and answers with its links. */
  const saveRule = async (page: Page): Promise<unknown[]> => {
    const answer = page.waitForResponse(
      (r) => r.url().endsWith(RULES_API) && r.request().method() === 'POST',
    );
    await page.getByRole('button', { name: /^Save rule/ }).click();
    const made = (await (await answer).json()) as { uid: string; spec: { links?: unknown[] } };
    rules.push(made.uid);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    return made.spec.links ?? [];
  };

  test('a board with an alert goes to Personal after the question, and back', async ({
    page,
    request,
  }) => {
    const title = `Lag ${crypto.randomUUID().slice(0, 8)}`;
    uid = await createBoard(request, title, [PANEL]);
    await openTree(page, `/t/demo/board/${uid}?${WINDOW}`);
    await addAlert(page);
    expect(await saveRule(page)).toHaveLength(1);

    // The same question by Move to… and by a drop.
    await moveTo(page, title, 'Personal');
    await expect(page.getByRole('dialog', { name: `Move “${title}” to Personal?` })).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const pin = page.locator('[data-tree-pin]');
    await dragTo(page, title, (await pin.isVisible()) ? pin : rowOf(page, 'Personal'));
    const ask = page.getByRole('dialog', { name: `Move “${title}” to Personal?` });
    await expect(ask).toContainText('1 alert rule loses its link and goes on firing.');
    await expect(ask).toContainText('It leaves Shared.');
    await ask.getByRole('button', { name: 'Move to Personal' }).click();
    await expect(menu(page).getByRole('status')).toHaveText(`Moved “${title}” to Personal`);
    await expect(item(page, 'Personal').getByRole('treeitem', { name: title })).toBeFocused();

    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(menu(page).getByRole('status')).toHaveText(`Moved “${title}” back to Shared`);
    await expect(item(page, 'Shared').getByRole('treeitem', { name: title })).toBeFocused();
  });

  test('an alert on a personal board: no overlays, no failure; without a link, or shared first', async ({
    page,
    request,
  }) => {
    const title = `Mine ${crypto.randomUUID().slice(0, 8)}`;
    uid = await createBoard(request, title, [PANEL]);
    expect(
      (await request.put(`${API}/boards/${uid}/folder`, { data: { folder: 'personal' } })).ok(),
    ).toBe(true);
    let overlays = 0;
    page.on('request', (r) => {
      if (r.url().includes(`/overlays`)) overlays += 1;
    });
    await openTree(page, `/t/demo/board/${uid}?${WINDOW}`);
    await expect(item(page, 'Personal').getByRole('treeitem', { name: title })).toBeVisible();
    await page.waitForTimeout(500);
    // Its link says nothing of the area: it may be asked once, before the tree is in.
    const first = overlays;
    expect(first).toBeLessThanOrEqual(2);
    await expect(page.getByText('Alerts could not be loaded.')).toHaveCount(0);

    await addAlert(page);
    const ask = page.getByRole('dialog', { name: 'Add an alert' });
    await expect(ask).toContainText('so they link to shared boards');
    await ask.getByRole('button', { name: 'Create without a link' }).click();
    expect(await saveRule(page)).toEqual([]);
    expect(overlays).toBe(first);

    await addAlert(page);
    await ask.getByRole('button', { name: 'Move the board to Shared…' }).click();
    await page
      .getByRole('dialog', { name: `Move “${title}”` })
      .getByRole('button', { name: 'Move', exact: true })
      .click();
    await expect(item(page, 'Shared').getByRole('treeitem', { name: title })).toHaveCount(1);
    expect(await saveRule(page)).toHaveLength(1);
  });
});

/**
 * `e2e:colour-by-value` (#422 part E; T28-004, T28 §4.2): against the http-mode BFF, all bars of a bar gauge get the colour of
 * their value in the panel editor and one bar its own: drawn at once, saved, and the same after a reload. Another kind holds
 * it. With thresholds the editor says that they win. No accessibility violation; on a phone nothing is wider than the screen.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard } from './boardApi.ts';
import { PLAIN_QUEUES, QUEUE_PANELS, QUEUES } from './byValueBoard.ts';
import { boardUrl } from './legendBeside.ts';
import { answerValues } from './mappedBoard.ts';

async function openEditor(page: Page, title: string): Promise<Locator> {
  await page.getByRole('button', { name: 'Edit board' }).click();
  await page.getByRole('button', { name: `Panel menu: ${title}` }).click();
  await page.getByRole('menuitem', { name: 'Edit panel' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit panel' });
  await expect(editor.locator('[data-overrides-section=""]')).toBeVisible();
  return editor;
}
/** The swatch lies over its radio button. */
const choose = (radio: Locator): Promise<void> => radio.locator('xpath=ancestor::label').click();
async function openOverrides(editor: Locator): Promise<Locator> {
  const toggle = editor.getByRole('button', { name: 'Overrides', exact: true });
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  return editor.getByRole('group', { name: 'All bars' });
}

test.describe('e2e:colour-by-value (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('set for all and for one, saved and reloaded; a line holds it; thresholds win', async ({
    page,
    request,
  }, info) => {
    test.setTimeout(90_000);
    await answerValues(page, QUEUES);
    uid = await createBoard(request, `CV ${info.project.name} ${crypto.randomUUID()}`, [
      PLAIN_QUEUES,
    ]);
    await page.goto(boardUrl(uid));
    const editor = await openEditor(page, 'Queues');
    const all = await openOverrides(editor);
    const byValue = all.getByRole('radio', { name: 'By value' });
    await choose(byValue);
    await expect(byValue).toBeChecked();
    for (const theme of ['light', 'dark']) {
      await page.evaluate((x) => {
        document.documentElement.dataset['theme'] = x;
      }, theme);
      const found = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .include('[data-overrides-section=""]')
        .analyze();
      expect(found.violations, theme).toEqual([]);
    }
    await editor.getByRole('button', { name: 'Add override' }).click();
    const card = editor.getByRole('group', { name: /^Override 1/ });
    await card.getByRole('combobox', { name: 'Name' }).fill('mail');
    await page.keyboard.press('Escape');
    await card.getByRole('button', { name: 'Add property' }).click();
    await page.getByRole('menuitem', { name: 'Colour' }).click();
    await choose(card.getByRole('radio', { name: 'Coral' }));

    // A line has no colour by value: it is held, and comes back.
    const kind = editor.getByRole('button', { name: /Visualisation$/ });
    for (const name of ['Line', 'Bar gauge']) {
      await kind.click();
      await page.getByRole('option', { name, exact: true }).click();
    }
    await expect(byValue).toBeChecked();
    await editor.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('status', { name: 'Save status' })).toHaveText(/Saved/);
    const stored = (await (await request.get(`${BOARDS_API}/${uid}`)).json()) as {
      schema_version: number;
      spec: { panels: { vis: { fields?: object } }[] };
    };
    expect(stored.schema_version).toBeGreaterThanOrEqual(45);
    expect(stored.spec.panels[0]?.vis.fields).toEqual({
      defaults: { colour: { mode: 'value' } },
      overrides: [
        {
          match: { by: 'name', name: 'mail' },
          set: { colour: { mode: 'fixed', token: 'series-6' } },
        },
      ],
    });
    await page.reload();
    const again = await openEditor(page, 'Queues');
    await expect(
      (await openOverrides(again)).getByRole('radio', { name: 'By value' }),
    ).toBeChecked();
    await again.getByRole('button', { name: 'Add threshold' }).click();
    await expect(again.getByRole('group', { name: 'All bars' })).toContainText(
      'Thresholds colour this panel: this colour doesn’t show.',
    );
  });

  test.describe('on a phone', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test('nothing is wider than the screen', async ({ page, request }, info) => {
      test.setTimeout(90_000);
      await answerValues(page, QUEUES);
      const title = `CP ${info.project.name} ${crypto.randomUUID()}`;
      uid = await createBoard(request, title, QUEUE_PANELS);
      await page.goto(boardUrl(uid));
      const editor = await openEditor(page, 'Mixed');
      const all = await openOverrides(editor);
      await all.scrollIntoViewIfNeeded();
      for (const row of await editor.locator('[data-colours=""]').all()) {
        const box = await row.boundingBox();
        expect((box?.x ?? 0) + (box?.width ?? 999)).toBeLessThanOrEqual(390);
        expect(await row.evaluate((x) => x.scrollWidth - x.clientWidth)).toBeLessThanOrEqual(0);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        390,
      );
    });
  });
});

/**
 * `e2e:own-thresholds` (#422; VIZ-140, T28-003, T28 §4.2): against the http-mode BFF, a gauge gets thresholds in percent and
 * one of its tiles thresholds of its own, in the panel editor: saved, and the same after a reload. Without Min and Max it
 * says what is missing. On a phone nothing is wider than the screen; the editor has no accessibility violation.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard } from './boardApi.ts';
import { boardUrl, panel } from './legendBeside.ts';
import { answerValues } from './mappedBoard.ts';
import { DISK_PANELS, DISKS, PERCENT, PLAIN } from './percentBoard.ts';

async function openEditor(page: Page, title: string): Promise<Locator> {
  await page.getByRole('button', { name: 'Edit board' }).click();
  await page.getByRole('button', { name: `Panel menu: ${title}` }).click();
  await page.getByRole('menuitem', { name: 'Edit panel' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit panel' });
  await expect(editor.locator('[data-thresholds=""]')).toBeVisible();
  return editor;
}
const tiles = (page: Page, title: string): Promise<(string | null)[]> =>
  panel(page, title)
    .locator('[data-stat-tile]')
    .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')));
async function choose(page: Page, trigger: Locator, option: string): Promise<void> {
  await trigger.click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

test.describe('e2e:own-thresholds (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('in percent, and one tile by its own: set, saved and reloaded', async ({
    page,
    request,
  }, info) => {
    test.setTimeout(90_000);
    await answerValues(page, DISKS);
    uid = await createBoard(request, `OT ${info.project.name} ${crypto.randomUUID()}`, [PLAIN]);
    await page.goto(boardUrl(uid));
    const editor = await openEditor(page, 'Disks');
    const all = editor.locator('[data-thresholds=""]');
    await all.getByRole('button', { name: 'Add threshold' }).click();
    await choose(page, all.getByRole('button', { name: /State$/ }), 'Failing');
    await all.getByRole('radio', { name: 'Percent' }).click();
    await expect(all.getByText(/^Percent needs Min and Max/)).toBeVisible();
    await all.getByRole('textbox', { name: 'Percent' }).fill('80');
    await editor.getByRole('textbox', { name: 'Min', exact: true }).last().fill('0');
    await editor.getByRole('textbox', { name: 'Max', exact: true }).last().fill('500');
    await expect(all.getByText('0 % is 0, 100 % is 500.')).toBeVisible();
    await expect(all.getByRole('textbox', { name: 'Label' })).toHaveAttribute(
      'placeholder',
      '≥ 400',
    );

    await editor.getByRole('button', { name: 'Add override' }).click();
    const card = editor.getByRole('group', { name: /^Override 1/ });
    await card.getByRole('combobox', { name: 'Name' }).fill('spool');
    await page.keyboard.press('Escape');
    await card.getByRole('button', { name: 'Add property' }).click();
    await page.getByRole('menuitem', { name: 'Thresholds' }).click();
    const own = card.getByRole('group', { name: 'Thresholds' });
    await own.getByRole('radio', { name: 'Values' }).click();
    await expect(own.getByRole('textbox', { name: 'Value', exact: true })).toHaveValue('400');
    await own.getByRole('textbox', { name: 'Value', exact: true }).fill('50');
    for (const theme of ['light', 'dark']) {
      await page.evaluate((x) => {
        document.documentElement.dataset['theme'] = x;
      }, theme);
      for (const include of ['[data-thresholds=""]', '[data-thresholds="own"]']) {
        const found = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
          .include(include)
          .analyze();
        expect(found.violations, `${theme} ${include}`).toEqual([]);
      }
    }
    await editor.getByRole('button', { name: 'Done' }).click();
    const wanted = [
      'archive: 450, Failing',
      'cache: 450, Failing',
      'spool: 60, Failing',
      'tmp: 90, OK',
    ];
    await expect.poll(() => tiles(page, 'Disks')).toEqual(wanted);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('status', { name: 'Save status' })).toHaveText(/Saved/);
    const stored = (await (await request.get(`${BOARDS_API}/${uid}`)).json()) as {
      schema_version: number;
      spec: { panels: { vis: object }[] };
    };
    expect(stored.schema_version).toBeGreaterThanOrEqual(44);
    const step = (value: number) => [{ value, state: 'failing', label: '' }];
    expect(stored.spec.panels[0]?.vis).toMatchObject({
      thresholds: { direction: 'above', mode: 'percent', steps: step(80) },
      options: { min: 0, max: 500 },
      fields: {
        overrides: [
          {
            match: { by: 'name', name: 'spool' },
            set: { thresholds: { direction: 'above', steps: step(50) } },
          },
        ],
      },
    });
    await page.reload();
    await expect.poll(() => tiles(page, 'Disks')).toEqual(wanted);
  });

  test('each by its own limits; what a change to a line holds comes back', async ({
    page,
    request,
  }, info) => {
    test.setTimeout(90_000);
    await answerValues(page, DISKS);
    uid = await createBoard(request, `OL ${info.project.name} ${crypto.randomUUID()}`, DISK_PANELS);
    await page.goto(boardUrl(uid));
    const wanted = [
      'archive: 450, OK',
      'cache: 450, Failing',
      'spool: 60, Degraded',
      'tmp: 90, OK',
    ];
    await expect.poll(() => tiles(page, 'Dials')).toEqual(wanted);
    const editor = await openEditor(page, 'Dials');
    const kind = editor.getByRole('button', { name: /Visualisation$/ });
    await choose(page, kind, 'Line');
    await expect(editor.locator('[data-held-fields]')).toContainText('Thresholds');
    await expect(editor.getByRole('radio', { name: 'Percent' })).toHaveCount(0);
    await choose(page, kind, 'Gauge');
    await expect(
      editor.locator('[data-thresholds=""]').getByRole('radio', { name: 'Percent' }),
    ).toBeChecked();
    await editor.getByRole('button', { name: 'Done' }).click();
    // The order of the tiles is an option, which a change of kind doesn't keep.
    await expect.poll(async () => (await tiles(page, 'Dials')).sort()).toEqual([...wanted].sort());
  });

  test('percents without limits judge nothing, and every tile says so', async ({
    page,
    request,
  }, info) => {
    await answerValues(page, DISKS);
    const vis = { thresholds: PERCENT, unit: { id: 'bytes' } };
    const without = (id: string, title: string, x: number, more: object) => ({
      ...PLAIN,
      id,
      title,
      grid: [x, 0, 6, 8] as const,
      vis: { ...(PLAIN.vis as object), ...vis, ...more },
    });
    uid = await createBoard(request, `ON ${info.project.name} ${crypto.randomUUID()}`, [
      without('p-1', 'Dials', 0, {}),
      without('p-2', 'Tiles', 6, {
        kind: 'stat',
        fields: {
          overrides: [{ match: { by: 'name', name: 'tmp' }, set: { min: 0, max: 100 } }],
        },
      }),
    ] as unknown as Parameters<typeof createBoard>[2]);
    await page.goto(boardUrl(uid));
    const none = (n: string, v: string): string => `${n}: ${v}, No thresholds`;
    const three = [none('archive', '450 B'), none('cache', '450 B'), none('spool', '60 B')];
    await expect
      .poll(async () => (await tiles(page, 'Dials')).sort())
      .toEqual([...three, none('tmp', '90 B')]);
    await expect
      .poll(async () => (await tiles(page, 'Tiles')).sort())
      .toEqual([...three, 'tmp: 90 B, Failing']);
  });

  test.describe('on a phone', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test('nothing is wider than the screen', async ({ page, request }, info) => {
      test.setTimeout(90_000);
      await answerValues(page, DISKS);
      const title = `OP ${info.project.name} ${crypto.randomUUID()}`;
      uid = await createBoard(request, title, DISK_PANELS);
      await page.goto(boardUrl(uid));
      const editor = await openEditor(page, 'Dials');
      for (const part of ['[data-thresholds=""]', '[data-thresholds="own"]']) {
        const el = editor.locator(part);
        await el.scrollIntoViewIfNeeded();
        const box = await el.boundingBox();
        expect((box?.x ?? 0) + (box?.width ?? 999), part).toBeLessThanOrEqual(390);
        const wide = await el.evaluate((x) => x.scrollWidth - x.clientWidth);
        expect(wide, part).toBeLessThanOrEqual(0);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        390,
      );
    });
  });
});

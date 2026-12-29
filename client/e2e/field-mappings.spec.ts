/**
 * `e2e:field-mappings` (#423; VIZ-141, T28-005, T22-013, T22-023, VIZ-067): against the http-mode BFF, a saved board whose
 * values are mapped: "0 is down, 1 is up, and there may be no data" reads so on a stat and in a table, with the glyph of
 * a problem, in the panel's chip, the tooltip and the Inspector; the rows that are exported keep their numbers. At
 * 390 px too, and without accessibility violations.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard } from './boardApi.ts';
import { boardUrl, panel } from './legendBeside.ts';
import { answerValues, LONG_PANELS, PANELS, THIN_PANELS, UP_DOWN } from './mappedBoard.ts';

test.describe('e2e:field-mappings (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('e2e:field-mappings', async ({ page, request }, info) => {
    test.setTimeout(90_000);
    await answerValues(page);
    uid = await createBoard(request, `FM ${info.project.name} ${crypto.randomUUID()}`, PANELS);
    const stored = (await (await request.get(`${BOARDS_API}/${uid}`)).json()) as {
      schema_version: number;
      spec: { panels: { vis: { fields: unknown } }[] };
    };
    expect(stored.schema_version).toBeGreaterThanOrEqual(43);
    expect(stored.spec.panels[0]?.vis.fields).toEqual({
      defaults: { mappings: UP_DOWN, noValue: 'no data' },
    });

    await page.goto(boardUrl(uid));
    const stat = panel(page, 'Services');
    const tiles = stat.locator('[data-stat-tile]');
    await expect(tiles).toHaveCount(4);
    const names = (): Promise<(string | null)[]> =>
      tiles.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')));
    expect(await names()).toEqual([
      'cart: DOWN, Failing',
      'checkout: UP, OK',
      'payments: UP, OK',
      'search: no data',
    ]);
    // Without any threshold the panel knows its problem.
    await expect(stat).toHaveAttribute('data-stat-state', 'failing');
    await expect(stat).toContainText('1 failing');

    // The tooltip has the number beside the text, and so has the Inspector.
    await tiles.nth(0).hover();
    await expect(page.locator('[data-stat-tooltip]:popover-open')).toContainText('DOWN · 0');
    await tiles.nth(0).click();
    const inspector = page.locator('[data-inspector]:not([data-closing])');
    await expect(inspector.locator('[data-inspector-value]')).toContainText('DOWN · 0');
    await expect(inspector).toContainText('Failing');
    await page.keyboard.press('Escape');

    // The table: coloured text and glyph in cells of the automatic type, a text by a pattern.
    const table = panel(page, 'Table');
    const row = (name: string) => table.getByRole('row').filter({ hasText: name });
    await expect(row('cart')).toContainText('■');
    await expect(row('cart')).toContainText('DOWN');
    await expect(row('checkout')).toContainText('UP');
    await expect(row('search')).toContainText('no data');
    await expect(row('Payments').locator('[data-series="6"]')).toHaveText('Payments');

    // The worst first, by the mapped state; the text is cut nowhere here.
    const load = panel(page, 'Load').getByRole('option');
    await expect(load.first()).toHaveText('checkout: Overloaded, Failing');
    await expect(load.filter({ hasText: 'cart' })).toHaveText('cart: Idle');

    const axe = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .include('[data-panel]')
      .analyze();
    expect(axe.violations).toEqual([]);

    // A phone: the same words, nothing wider than the screen.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(tiles).toHaveCount(4);
    await expect(tiles.nth(0)).toHaveAccessibleName('cart: DOWN, Failing');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
  });

  test('e2e:field-mappings long texts', async ({ page, request }, info) => {
    test.setTimeout(90_000);
    await answerValues(page);
    uid = await createBoard(request, `FL ${info.project.name} ${crypto.randomUUID()}`, LONG_PANELS);
    // 'Slices' is about as high as it is wide, so its legend goes under the pie; that of 'Wide' stands beside it.
    for (const width of [1440, 1000]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(boardUrl(uid));
      for (const title of ['Slices', 'Wide']) {
        const entries = panel(page, title).locator('[data-legend-key]');
        await expect(entries).toHaveCount(3);
        const cut = await entries.evaluateAll((els) =>
          els.map((el) => {
            const [, name, value] = [...el.children] as HTMLElement[];
            const over = (x?: HTMLElement) => x !== undefined && x.scrollWidth > x.clientWidth;
            return { name: over(name), value: over(value), text: el.textContent };
          }),
        );
        const at = `${title} at ${String(width)}`;
        expect(
          cut.map((x) => x.name),
          at,
        ).toEqual([false, false, false]);
        expect(cut.find((x) => x.text.startsWith('cart'))?.value, at).toBe(false);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
    }
  });

  test('e2e:pie-rest: a pie with thin slices comes to rest at every width', async ({
    page,
    request,
  }, info) => {
    test.setTimeout(120_000);
    await answerValues(page);
    uid = await createBoard(request, `PR ${info.project.name} ${crypto.randomUUID()}`, THIN_PANELS);
    await page.setViewportSize({ width: 1000, height: 1300 });
    await page.goto(boardUrl(uid));
    await expect(page.locator('[data-pie-area] canvas')).toHaveCount(THIN_PANELS.length);
    const moving: string[] = [];
    const first = new Map<string, string>();
    // Grown and shrunk; the cells go from under 200 px to over 500 px, across every change of place of the legend.
    const widths = Array.from({ length: 29 }, (_, i) => 1000 + 25 * i);
    for (const width of [...widths, ...widths.toReversed()]) {
      await page.setViewportSize({ width, height: 1300 });
      const seen = await page.evaluate(async () => {
        const frame = (): Promise<number> => new Promise((r) => requestAnimationFrame(r));
        // The new size, and what comes of it once.
        for (let i = 0; i < 6; i++) await frame();
        const pies = [...document.querySelectorAll('[data-panel]')];
        const states = pies.map(() => new Set<string>());
        for (let i = 0; i < 20; i++) {
          await frame();
          pies.forEach((p, k) => {
            const area = p.querySelector('[data-pie-area]')?.getBoundingClientRect();
            const rows = p.querySelectorAll('[data-legend-key]').length;
            states[k]?.add(`${String(area?.width)}x${String(area?.height)}, ${String(rows)} rows`);
          });
        }
        return pies.map((p, k) => {
          const cell = p.querySelector('[data-pie-area]')?.parentElement?.getBoundingClientRect();
          const title = p.querySelector('h3')?.textContent ?? '';
          return {
            at: `${title}, a cell of ${String(cell?.width)}x${String(cell?.height)}`,
            states: [...(states[k] ?? [])],
          };
        });
      });
      for (const x of seen) {
        if (x.states.length !== 1) moving.push(`${x.at}: ${x.states.join(' | ')}`);
        // The same when it shrinks as when it grew.
        const [state = ''] = x.states;
        const was = first.get(x.at) ?? state;
        first.set(x.at, was);
        if (was !== state) moving.push(`${x.at}: ${was}, then ${state}`);
      }
    }
    expect(moving).toEqual([]);
  });
});

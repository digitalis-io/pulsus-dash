/**
 * `e2e:phone-shell` (#883, VL-017): on a phone the page has the whole width, and the menu is a sheet over
 * it from the header's button. Nothing is wider than the screen, and nothing jumps. A board shows one panel a row.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, deleteBoard, panelSpec, type PanelInput } from './boardApi.ts';
import { DEEP, item, seedTree, tree } from './boardTreeKit.ts';
import { animationsDone, EXPLORE_RESULT, LOGS_RESULT, open } from './helpers.ts';
import { answerWith, boardUrl, drawn, panel } from './legendBeside.ts';

const button = (page: Page) => page.getByRole('button', { name: 'Open menu' });
const sheet = (page: Page) => page.getByRole('dialog', { name: 'Menu' });
const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });

const PAGES = [
  '/t/demo/boards',
  '/t/demo/board/b-1',
  '/t/demo/board/b-3?from=2026-11-18T23:03:00.000Z&to=2026-11-19T13:03:35.000Z&refresh=30s',
  EXPLORE_RESULT,
  LOGS_RESULT,
  '/t/demo/alerts/history',
  '/t/demo/alerts/rules',
  '/t/demo/alerts/rules/new',
  '/t/demo/alerts/routing',
  '/t/demo/alerts/contact-points',
  '/t/demo/alerts/contact-points/new',
  '/t/demo/admin',
  '/t/demo/admin/users',
];

/** What reaches past the screen's right edge, but for what its own element scrolls or cuts. */
const wide = (page: Page) =>
  page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    const out: string[] = [];
    if (document.documentElement.scrollWidth > w) out.push('the page');
    for (const e of document.querySelectorAll('body *')) {
      const b = e.getBoundingClientRect();
      if (b.width === 0 || b.right <= w + 0.5) continue;
      let inside = false;
      for (let a = e.parentElement; a !== null && !inside; a = a.parentElement)
        inside =
          getComputedStyle(a).overflowX !== 'visible' && a.getBoundingClientRect().right <= w + 0.5;
      if (!inside) out.push(`${e.tagName} ${e.textContent.slice(0, 30)}`);
    }
    return out;
  });

/** The header's controls and the name, none over another. */
async function apart(page: Page): Promise<void> {
  const header = page.getByRole('banner');
  const boxes = await Promise.all(
    [
      button(page),
      header.getByRole('heading', { level: 1 }),
      header.getByRole('group', { name: 'Time range' }),
      header.getByRole('group', { name: 'Refresh' }),
      header.getByRole('button', { name: /user menu/ }),
    ].map((x) => x.boundingBox()),
  );
  for (const [i, a] of boxes.entries())
    for (const [j, b] of boxes.entries()) {
      if (a === null || b === null)
        throw new Error(`control ${String(a === null ? i : j)} is away`);
      if (j <= i) continue;
      const over =
        a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
      expect(over, `${String(i)} and ${String(j)}`).toBe(false);
    }
}

test.describe('e2e:phone-shell', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  for (const theme of ['dark', 'light'] as const)
    for (const width of [390, 360]) {
      test(`${theme}, ${String(width)} px: every page has the whole width`, async ({ page }) => {
        test.setTimeout(90_000);
        await page.setViewportSize({ width, height: 844 });
        await page.addInitScript((t) => {
          localStorage.setItem('pulsus-dash.theme', t);
          // Open and wide, as on a wide screen.
          localStorage.setItem('pulsus-dash.sidebarWidth', '{"own":300,"fit":null}');
        }, theme);
        for (const url of PAGES) {
          await open(page, url);
          await page.waitForLoadState('networkidle');
          await expect(nav(page)).toHaveCount(0);
          expect(await page.locator('main').boundingBox(), url).toMatchObject({ x: 0, width });
          expect(await wide(page), url).toEqual([]);
          await apart(page);
        }
      });
    }

  test('the sheet: focus stays in it and returns; Escape, a press beside it, its button', async ({
    page,
  }) => {
    await open(page, '/t/demo/query/logql');
    await button(page).click();
    await expect(sheet(page)).toBeVisible();
    await animationsDone(page);
    await expect.poll(async () => (await sheet(page).boundingBox())?.x).toBe(0);
    expect(await sheet(page).boundingBox()).toMatchObject({ y: 0, height: 844, width: 276 });
    // The page did not move behind it.
    expect(await page.locator('main').boundingBox()).toMatchObject({ x: 0, width: 390 });
    for (let i = 0; i < 24; i++) {
      await page.keyboard.press('Tab');
      expect(await sheet(page).evaluate((d) => d.contains(document.activeElement))).toBe(true);
    }
    const axe = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .include('[role="dialog"]')
      .analyze();
    expect(axe.violations.filter((v) => v.id !== 'label-content-name-mismatch')).toEqual([]);

    await page.keyboard.press('Escape');
    await expect(sheet(page)).toHaveCount(0);
    await expect(button(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(sheet(page)).toBeVisible();
    await animationsDone(page);
    await page.touchscreen.tap(340, 500);
    await expect(sheet(page)).toHaveCount(0);
    await expect(button(page)).toBeFocused();
    await button(page).tap();
    await sheet(page).getByRole('button', { name: 'Close menu' }).tap();
    await expect(sheet(page)).toHaveCount(0);
    await expect(button(page)).toBeFocused();
  });

  test('choosing a page or a board closes it, the open one too', async ({ page }) => {
    await seedTree(page, DEEP);
    await open(page, '/t/demo/boards');
    await button(page).tap();
    await item(page, 'Release health').tap();
    await expect(page).toHaveURL(/\/board\/t-1/);
    await expect(sheet(page)).toHaveCount(0);
    await button(page).tap();
    await item(page, 'Release health').tap();
    await expect(sheet(page)).toHaveCount(0);
    await button(page).tap();
    await tree(page).waitFor();
    await sheet(page).getByRole('link', { name: 'Admin' }).tap();
    await expect(page).toHaveURL(/\/admin/);
    await expect(sheet(page)).toHaveCount(0);
    await expect(button(page)).toBeFocused();
  });

  test('unsaved work: the question is asked over the page, and can be answered', async ({
    page,
  }) => {
    await open(page, '/t/demo/board/b-1');
    await page.getByRole('button', { name: 'Edit board' }).click();
    await page.getByRole('button', { name: 'Add panel', exact: true }).click();
    await page.getByRole('dialog').waitFor();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await button(page).tap();
    await sheet(page).getByRole('link', { name: 'Admin' }).tap();
    const ask = page.getByRole('dialog', { name: 'Discard unsaved changes?' });
    await expect(ask).toBeVisible();
    await expect(sheet(page)).toHaveCount(0);
    expect(await ask.evaluate((d) => d.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(ask).toHaveCount(0);
    await expect(page).toHaveURL(/\/board\/b-1/);
    await expect(page.getByRole('button', { name: 'Save' })).toBeEnabled();
    await expect(button(page)).toBeFocused();
  });

  test('nothing jumps on load, nor as the window gets wider and narrower', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('pulsus-dash.sidebar', 'expanded');
      localStorage.setItem('pulsus-dash.sidebarWidth', '{"own":230,"fit":null}');
      const seen: string[] = [];
      Object.assign(window, { seen });
      const look = (): void => {
        const main = document.querySelector('main');
        if (main !== null) {
          // Where the page begins: at the screen's edge or at the sidebar's, never between.
          const at = String(main.getBoundingClientRect().left);
          if (seen.at(-1) !== at) seen.push(at);
        }
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    });
    const stored = () =>
      page.evaluate(() => [
        localStorage.getItem('pulsus-dash.sidebar'),
        localStorage.getItem('pulsus-dash.sidebarWidth'),
      ]);
    const before = ['expanded', '{"own":230,"fit":null}'];
    await open(page, '/t/demo/boards');
    await button(page).tap();
    await sheet(page).getByRole('button', { name: 'Close menu' }).tap();
    await expect(sheet(page)).toHaveCount(0);
    expect(await stored()).toEqual(before);
    for (const width of [480, 479, 800]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(nav(page)).toHaveCount(width < 480 ? 0 : 1);
      await page.waitForTimeout(400);
    }
    expect(await page.evaluate(() => (window as unknown as { seen: string[] }).seen)).toEqual([
      '0',
      '230',
      '0',
      '230',
    ]);
    expect(await stored()).toEqual(before);
  });

  test('reduced motion: it is there and gone at once', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page, '/t/demo/boards');
    await button(page).tap();
    await expect(sheet(page)).toBeVisible();
    expect(
      await sheet(page).evaluate(
        (d) =>
          (d.parentElement?.getAnimations() ?? []).length + (d.getBoundingClientRect().left || 0),
      ),
    ).toBe(0);
  });
});

/** The panels as they lie on the page: each one's title and box, rounded, from the top. */
const lie = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('.react-grid-item')]
      .map((e) => {
        const b = e.getBoundingClientRect();
        const y = Math.round(b.top + window.scrollY);
        const [x, w, h] = [b.left, b.width, b.height].map(Math.round);
        return { title: e.querySelector('h3')?.textContent ?? '', x, y, w, h };
      })
      .sort((a, b) => a.y - b.y || (a.x ?? 0) - (b.x ?? 0)),
  );

test.describe('e2e:phone-board (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 390, height: 844 }, hasTouch: true });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('one panel a row in both modes, and the stored layout stays', async ({ page, request }) => {
    test.setTimeout(60_000);
    await answerWith(page, () => ({ names: ['checkout', 'cart'], scale: 1 }));
    const p = (id: string, title: string, grid: PanelInput['grid'], kind = 'line') =>
      panelSpec({ id, title, grid, text: 'load', vis: { kind } });
    const spec = {
      title: `Phone ${crypto.randomUUID()}`,
      panels: [
        p('p-1', 'Right', [6, 0, 6, 8]),
        p('p-2', 'Left', [0, 0, 6, 8]),
        p('p-3', 'Low', [0, 8, 3, 3]),
        p('p-4', 'Number', [3, 8, 3, 3], 'stat'),
      ],
      sections: [
        {
          id: 's-1',
          title: 'More',
          collapsed: false,
          panels: [p('p-5', 'First', [0, 0, 4, 6]), p('p-6', 'Second', [4, 0, 8, 6])],
        },
      ],
    };
    const made = await request.post(BOARDS_API, { data: { spec } });
    expect(made.status()).toBe(201);
    uid = ((await made.json()) as { uid: string }).uid;
    await page.goto(boardUrl(uid));
    const titles = ['Left', 'Right', 'Low', 'Number', 'First', 'Second'];
    await expect.poll(async () => (await lie(page)).map((r) => r.title)).toEqual(titles);
    const stacked = async (): Promise<void> => {
      const rows = await lie(page);
      expect(rows.map((r) => r.title)).toEqual(titles);
      // The section's stand in from its edges.
      for (const of of [rows.slice(0, 4), rows.slice(4)])
        expect(new Set(of.map((r) => `${String(r.x)} ${String(r.w)}`)).size).toBe(1);
      expect(rows[0]?.w).toBeGreaterThan(340);
      for (const [i, r] of rows.entries()) {
        const next = rows[i + 1];
        if (next !== undefined) expect(next.y).toBeGreaterThan(r.y + (r.h ?? 0));
      }
    };
    await stacked();
    expect(await wide(page)).toEqual([]);
    await page.getByRole('button', { name: 'Edit board' }).tap();
    await expect(page.getByRole('button', { name: 'Done' })).toBeVisible();
    await stacked();
    await expect(page.getByRole('button', { name: /^Move or resize/ })).toHaveCount(0);
    await expect(page.locator('.react-resizable-handle')).toHaveCount(0);
    // Turned, the board has the layout that is stored, and nothing to save.
    await page.setViewportSize({ width: 844, height: 390 });
    await expect
      .poll(async () => {
        const rows = await lie(page);
        return rows.filter((r) => r.y === rows[0]?.y).map((r) => r.title);
      })
      .toEqual(['Left', 'Right']);
    await expect(page.getByRole('button', { name: 'Move or resize: Left' })).toHaveCount(1);
    const now = (await (await request.get(`${BOARDS_API}/${uid}`)).json()) as {
      version: number;
      spec: { panels: { grid: unknown }[] };
    };
    expect(now.version).toBe(1);
    expect(now.spec.panels.map((x) => x.grid)).toEqual(spec.panels.map((x) => x.grid));
    // Turned back, no frame has a panel of the screen's old width.
    await page.evaluate(() => {
      const wide: number[] = [];
      Object.assign(window, { wide });
      const look = (): void => {
        const w = document.documentElement;
        if (w.scrollWidth > w.clientWidth) wide.push(w.scrollWidth);
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(async () => (await lie(page)).map((r) => r.title)).toEqual(titles);
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => (window as unknown as { wide: number[] }).wide)).toEqual([]);
  });

  test('the editor at 360 px: a label is never wider than its button', async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 360, height: 844 });
    await answerWith(page, () => ({ names: ['checkout'], scale: 1 }));
    const one = panelSpec({
      id: 'p-1',
      title: 'Load',
      grid: [0, 0, 6, 8],
      text: 'load',
      vis: { kind: 'line' },
    });
    const made = await request.post(BOARDS_API, {
      data: { spec: { title: `Phone ${crypto.randomUUID()}`, panels: [one], sections: [] } },
    });
    uid = ((await made.json()) as { uid: string }).uid;
    await page.goto(boardUrl(uid));
    await drawn(page, 1);
    await page.getByRole('button', { name: 'Edit board' }).tap();
    await panel(page, 'Load').getByRole('button', { name: /menu/i }).tap();
    await page.getByRole('menuitem', { name: 'Edit panel' }).tap();
    const run = page.getByRole('dialog').getByRole('button', { name: 'Run query' });
    await expect(run).toBeVisible();
    const over = await run.evaluate((b) => {
      const range = document.createRange();
      range.selectNodeContents(b);
      const [text, box] = [range.getBoundingClientRect(), b.getBoundingClientRect()];
      return [box.left - text.left, text.right - box.right, box.right - window.innerWidth];
    });
    for (const x of over) expect(x).toBeLessThanOrEqual(0);
  });
});

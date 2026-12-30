/**
 * `e2e:series-colour` (#888 part D4; T28-004, VIZ-140, VIZ-067): against the PulsusDB fake's BFF, with answers made in
 * the page, on the renderer of the build. In Edit mode a series' colour is set from its swatch in the legend, by
 * pointer, by keyboard and by touch, in a table below and beside its chart, a list and chips: the chart, the row and
 * the tooltip have it at once, it is saved as one override and is there after a reload. Nothing moves between View
 * and Edit mode, and the swatch's button is what a press meets, 24 px wide and high.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard, type PanelInput } from './boardApi.ts';
import { axeSerious } from './helpers.ts';
import { answerWith, boardUrl, drawn, panel } from './legendBeside.ts';
import { pixels, rowColour, token } from './seriesColour.ts';

const NAMES = ['checkout', 'cart', 'search'];
const line = (
  id: string,
  title: string,
  grid: [number, number, number, number],
  legend: Record<string, unknown>,
): PanelInput => ({
  id,
  title,
  grid,
  text: `load_${id.replace('-', '_')}`,
  vis: { kind: 'line', legendFormat: '{{pod}}', options: { lineWidth: 3 }, legend },
});
const PANELS: PanelInput[] = [
  line('p-1', 'Below', [0, 0, 6, 9], { mode: 'table' }),
  line('p-2', 'Beside', [6, 0, 6, 9], { mode: 'table', placement: 'right', columns: ['last'] }),
  line('p-3', 'List', [0, 9, 6, 6], { mode: 'list' }),
  line('p-4', 'Chips', [6, 9, 6, 5], { mode: 'table' }),
];
const TITLES = ['Below', 'Beside', 'List', 'Chips'];

const swatch = (p: Locator, name: string): Locator =>
  p.getByRole('button', { name: `Colour of ${name}`, exact: true });
const picker = (page: Page, name: string): Locator =>
  page.getByRole('dialog', { name: `Colour of ${name}`, exact: true });

/** The boxes of the chart, the legend and each row and swatch of a panel. */
const shape = (p: Locator): Promise<number[][]> =>
  p.locator('[data-legend]').evaluate((stack) =>
    [
      stack.firstElementChild,
      ...stack.querySelectorAll(
        '[data-panel-legend], th, td, li, [data-row-button], [data-swatch]',
      ),
    ].map((el) => {
      const r = el?.getBoundingClientRect();
      return r === undefined ? [] : [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 10));
    }),
  );

test.describe('e2e:series-colour (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 1100 } });

  let uid: string | null = null;
  test.beforeEach(async ({ page, request }, info) => {
    await answerWith(page, () => ({ names: NAMES, scale: 1 }));
    uid = await createBoard(request, `Colour ${info.project.name} ${crypto.randomUUID()}`, PANELS);
    await page.goto(boardUrl(uid));
    await drawn(page, 4);
  });
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });
  const saved = async (request: Parameters<typeof deleteBoard>[0], i: number) => {
    const got = (await (await request.get(`${BOARDS_API}/${uid ?? ''}`)).json()) as {
      spec: { panels: { vis: { fields?: unknown } }[] };
    };
    return got.spec.panels[i]?.vis.fields;
  };
  const save = async (page: Page): Promise<void> => {
    const done = page.waitForResponse(
      (r) => r.request().method() === 'PUT' && r.url().includes(BOARDS_API),
    );
    await page.keyboard.press('Control+s');
    expect((await done).status()).toBe(200);
  };

  test('nothing moves in Edit mode; the button is 24 px and on top of its swatch', async ({
    page,
  }) => {
    await page.mouse.move(2, 2);
    // The panels' own height in Edit mode is the same: only the legend is compared, from its stack.
    const before = await Promise.all(TITLES.map((x) => shape(panel(page, x))));
    await expect(page.getByRole('button', { name: /^Colour of / })).toHaveCount(0);
    await page.getByRole('button', { name: 'Edit board' }).click();
    for (const [i, title] of TITLES.entries()) {
      const p = panel(page, title);
      await expect(p.getByRole('button', { name: /^Colour of / })).toHaveCount(3);
      const now = await shape(p);
      const [ox = 0, oy = 0] = now[0] ?? [];
      const [bx = 0, by = 0] = before[i]?.[0] ?? [];
      const at = (s: number[][] | undefined, x: number, y: number) =>
        s?.map(([a = 0, b = 0, w, h]) => [a - x, b - y, w, h]);
      expect(at(now, ox, oy), title).toEqual(at(before[i], bx, by));
      for (const name of NAMES) {
        const hit = await swatch(p, name).evaluate((el) => {
          const r = el.getBoundingClientRect();
          const dot = el.parentElement?.querySelector('[data-swatch]')?.getBoundingClientRect();
          const mid = [r.x + r.width / 2, r.y + r.height / 2] as const;
          const inside = [
            [r.x + 2, r.y + 2],
            [r.right - 2, r.y + 2],
            [r.x + 2, r.bottom - 2],
            [r.right - 2, r.bottom - 2],
            mid,
          ].every(([x = 0, y = 0]) => document.elementFromPoint(x, y) === el);
          return {
            size: [r.width, r.height],
            inside,
            holds:
              dot !== undefined &&
              dot.left >= r.left &&
              dot.right <= r.right &&
              dot.top >= r.top &&
              dot.bottom <= r.bottom,
          };
        });
        expect(hit, `${title} ${name}`).toEqual({ size: [24, 24], inside: true, holds: true });
      }
    }
    expect(await axeSerious(page)).toEqual([]);
  });

  test('a pie’s legend: nothing moves, and a slice takes the colour of its swatch (#883)', async ({
    page,
    request,
  }) => {
    await deleteBoard(request, uid);
    uid = await createBoard(request, `Pie ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Parts',
        grid: [0, 0, 6, 8],
        text: 'parts',
        vis: { kind: 'pie', legendFormat: '{{pod}}' },
      },
    ]);
    await page.goto(boardUrl(uid));
    await drawn(page, 1);
    const p = panel(page, 'Parts');
    const entries = p.locator('[data-pie-legend] [data-row-button]');
    const lie = () =>
      entries.evaluateAll((all) =>
        all.map((e) => {
          const [r, cell] = [e, e.closest('[data-pie-cell]')].map((x) =>
            x?.getBoundingClientRect(),
          );
          return [(r?.x ?? 0) - (cell?.x ?? 0), (r?.y ?? 0) - (cell?.y ?? 0), r?.width, r?.height];
        }),
      );
    const before = await lie();
    await page.getByRole('button', { name: 'Edit board' }).click();
    await expect(swatch(p, 'cart')).toBeVisible();
    expect(await lie()).toEqual(before);
    const hit = await swatch(p, 'cart').evaluate((el) => {
      const r = el.getBoundingClientRect();
      const dot = el.parentElement
        ?.querySelector('[data-row-button] > span')
        ?.getBoundingClientRect();
      const at = document.elementFromPoint(r.x + 2, r.y + r.height / 2);
      return [r.width, r.height, at === el, (dot?.left ?? 0) > r.left, (dot?.right ?? 0) < r.right];
    });
    expect(hit).toEqual([24, 24, true, true, true]);
    const coral = await token(page, '--series-6');
    await swatch(p, 'cart').click();
    await picker(page, 'cart').locator('[data-token="series-6"]').click();
    await page.keyboard.press('Escape');
    await expect(swatch(p, 'cart')).toBeFocused();
    await expect
      .poll(() =>
        entries
          .filter({ hasText: 'cart' })
          .locator('span')
          .first()
          .evaluate((e) => (getComputedStyle(e).backgroundColor.match(/\d+/g) ?? []).join()),
      )
      .toBe(coral);
    await save(page);
    expect(await saved(request, 0)).toEqual({
      overrides: [
        {
          match: { by: 'name', name: 'cart' },
          set: { colour: { mode: 'fixed', token: 'series-6' } },
        },
      ],
    });
  });

  test('by pointer: the chart, the row and the tooltip; saved as one override; reloaded', async ({
    page,
    request,
  }) => {
    await page.getByRole('button', { name: 'Edit board' }).click();
    const violet = await token(page, '--series-7');
    for (const [i, title] of TITLES.entries()) {
      const p = panel(page, title);
      await swatch(p, 'cart').click();
      const d = picker(page, 'cart');
      await expect(d.getByRole('radio')).toHaveCount(8);
      if (i === 0) {
        await expect(d.getByRole('button', { name: 'Undo' })).toBeDisabled();
        expect(await axeSerious(page)).toEqual([]);
      }
      await d.locator('[data-token="series-7"]').click();
      await expect(d.getByRole('radio', { name: 'Violet' })).toBeChecked();
      await page.keyboard.press('Escape');
      await expect(d).toHaveCount(0);
      await expect(swatch(p, 'cart')).toBeFocused();
      expect(await rowColour(p, 'cart')).toBe(violet);
      await page.mouse.move(2, 2);
      await expect.poll(() => pixels(page, p, violet)).toBeGreaterThan(100);
    }
    await save(page);
    for (const i of [0, 1, 2, 3])
      expect(await saved(request, i)).toEqual({
        overrides: [
          {
            match: { by: 'name', name: 'cart' },
            set: { colour: { mode: 'fixed', token: 'series-7' } },
          },
        ],
      });
    await page.reload();
    await drawn(page, 4);
    const p = panel(page, 'Beside');
    expect(await rowColour(p, 'cart')).toBe(violet);
    await expect.poll(() => pixels(page, p, violet)).toBeGreaterThan(100);
    // The tooltip's row, too.
    const box = await p.locator('[data-chart-frame]').boundingBox();
    if (box === null) throw new Error('no chart');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.move(box.x + box.width / 2 + 3, box.y + box.height / 2);
    const row = page.locator('[data-row]').filter({ hasText: 'cart' }).first();
    await expect(row).toBeVisible();
    expect(
      await row
        .locator('> span')
        .first()
        .evaluate((el) =>
          (getComputedStyle(el).backgroundColor.match(/\d+/g) ?? []).slice(0, 3).join(),
        ),
    ).toBe(violet);
  });

  test('by keys alone, in every form of the legend: Tab to a row, its arrow, the colours and back', async ({
    page,
  }) => {
    const key = (k: string): Promise<void> => page.keyboard.press(k);
    /** From the top of `p`: Tab until `to` has the focus, never through a swatch's button. */
    const tabTo = async (to: Locator): Promise<void> => {
      for (let i = 0; i < 120; i++) {
        if (await to.evaluate((el) => el === document.activeElement)) return;
        await key('Tab');
        const on = await page.evaluate(() => document.activeElement?.matches('[data-colour-of]'));
        expect(on, 'a series is one tab stop').toBe(false);
      }
      throw new Error('Tab does not reach the row');
    };
    const row = (p: Locator): Locator => p.locator('[data-row-button]').filter({ hasText: 'cart' });
    const there = async (p: Locator, title: string): Promise<void> => {
      await tabTo(row(p));
      await expect(row(p)).toHaveAccessibleDescription('Left arrow: colour');
      await key('ArrowLeft');
      await expect(swatch(p, 'cart')).toBeFocused();
      const ring = await swatch(p, 'cart').evaluate((el) => {
        const s = getComputedStyle(el, '::before');
        return [s.outlineStyle, Number.parseFloat(s.outlineWidth) >= 2];
      });
      expect(ring, `${title}: the focus shows`).toEqual(['solid', true]);
      await key('Enter');
      const d = picker(page, 'cart');
      await expect(d.getByRole('radio').first()).toBeVisible();
      await key('ArrowRight');
      await expect(d.getByRole('radio', { checked: true })).toBeFocused();
      await key('Escape');
      await expect(d).toHaveCount(0);
      await expect(swatch(p, 'cart')).toBeFocused();
      await key('ArrowRight');
      await expect(row(p)).toBeFocused();
    };
    await tabTo(page.getByRole('button', { name: 'Edit board' }));
    await key('Enter');
    for (const title of TITLES) {
      const p = panel(page, title);
      await expect(p.getByRole('button', { name: /^Colour of / })).toHaveCount(3);
      await there(p, title);
    }
    // The preview of the panel editor.
    await panel(page, 'Below').scrollIntoViewIfNeeded();
    for (let i = 0; i < 200; i++) {
      await key('Shift+Tab');
      const name = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
      if (name === 'Panel menu: Below') break;
    }
    await key('Enter');
    await expect(page.getByRole('menuitem', { name: 'Edit panel' })).toBeVisible();
    await key('Home');
    await key('Enter');
    const preview = page
      .getByRole('dialog', { name: 'Edit panel' })
      .locator('[data-panel-preview]');
    await expect(swatch(preview, 'cart')).toHaveCount(1);
    await there(preview, 'Preview');
  });

  test('by keyboard: from the row and back; Undo; Automatic', async ({ page, request }) => {
    await page.getByRole('button', { name: 'Edit board' }).click();
    const p = panel(page, 'List');
    const row = p.locator('[data-row-button]').filter({ hasText: 'search' });
    const own = await rowColour(p, 'search');
    await row.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(swatch(p, 'search')).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(row).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Enter');
    const d = picker(page, 'search');
    await expect(d).toBeVisible();
    // One tab stop for the eight; the arrows choose.
    await d.getByRole('radio', { name: 'Blue' }).focus();
    await page.keyboard.press('Space');
    await expect(d.getByRole('radio', { name: 'Blue' })).toBeChecked();
    await page.keyboard.press('ArrowRight');
    await expect(d.getByRole('radio', { name: 'Ochre' })).toBeChecked();
    expect(await rowColour(p, 'search')).toBe(await token(page, '--series-2'));
    await page.keyboard.press('Tab');
    await expect(d.getByRole('button', { name: 'Automatic' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(d.getByRole('button', { name: 'Undo' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => rowColour(p, 'search')).toBe(own);
    await d.locator('[data-token="series-8"]').click();
    await d.getByRole('button', { name: 'Automatic' }).click();
    await expect.poll(() => rowColour(p, 'search')).toBe(own);
    await d.locator('[data-token="series-4"]').click();
    // The picker and the focus survive a save.
    await save(page);
    await expect(d.getByRole('radio', { name: 'Magenta' })).toBeFocused();
    await expect(d.getByRole('button', { name: 'Undo' })).toBeEnabled();
    await page.keyboard.press('Escape');
    expect(await saved(request, 2)).toEqual({
      overrides: [
        {
          match: { by: 'name', name: 'search' },
          set: { colour: { mode: 'fixed', token: 'series-4' } },
        },
      ],
    });
  });

  test('a scrolled table: its header stays over the buttons', async ({ page, request }, info) => {
    const names = Array.from({ length: 30 }, (_, i) => `pod-${String(i)}`);
    await answerWith(page, () => ({ names, scale: 1 }));
    await deleteBoard(request, uid);
    uid = await createBoard(request, `Scroll ${info.project.name} ${crypto.randomUUID()}`, [
      line('p-1', 'Below', [0, 0, 6, 9], { mode: 'table' }),
      line('p-2', 'Beside', [6, 0, 6, 9], { mode: 'table', placement: 'right' }),
    ]);
    await page.goto(boardUrl(uid));
    await drawn(page, 2);
    await page.getByRole('button', { name: 'Edit board' }).click();
    for (const title of ['Below', 'Beside']) {
      const p = panel(page, title);
      await expect(p.getByRole('button', { name: 'Colour of pod-0', exact: true })).toHaveCount(1);
      const over = await p.getByRole('region').evaluate((wrap) => {
        const head = wrap.querySelector('th')?.getBoundingClientRect();
        const tops: (string | null)[] = [];
        // Rows pass under the header a few pixels at a time.
        for (let y = 4; y < 80; y += 4) {
          wrap.scrollTop = y;
          for (const b of wrap.querySelectorAll('[data-colour-of]')) {
            const r = b.getBoundingClientRect();
            const mid = r.y + r.height / 2;
            if (head === undefined || mid < head.top + 1 || mid > head.bottom - 1) continue;
            const at = document.elementFromPoint(r.x + r.width / 2, mid);
            tops.push(at?.closest('th') ? 'header' : (at?.tagName ?? null));
          }
        }
        return tops;
      });
      expect(over.length, title).toBeGreaterThan(5);
      expect(new Set(over), title).toEqual(new Set(['header']));
    }
  });

  test('in the panel editor: two rows where it is narrow, and where a colour does not show', async ({
    page,
  }) => {
    await page.getByRole('button', { name: 'Edit board' }).click();
    const p = panel(page, 'Below');
    await p.hover();
    await p.getByRole('button', { name: /^Panel menu/ }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    const d = page.getByRole('dialog', { name: 'Edit panel' });
    const preview = d.locator('[data-panel-preview]');
    await swatch(preview, 'checkout').click();
    await picker(page, 'checkout').locator('[data-token="series-6"]').click();
    await page.keyboard.press('Escape');
    const card = d.getByRole('group', { name: 'Override 1: checkout' });
    await expect(card.getByRole('radio', { name: 'Coral' })).toBeChecked();
    const colours = card.locator('[data-colours] [data-token]');
    await expect(colours).toHaveCount(8);
    const tops = await colours.evaluateAll((all) => [
      ...new Set(all.map((x) => Math.round(x.getBoundingClientRect().top))),
    ]);
    expect([1, 2]).toContain(tops.length);
    expect(await axeSerious(page)).toEqual([]);
  });
});

test.describe('e2e:series-colour by touch (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 820, height: 1100 }, hasTouch: true });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('a tap on the swatch, not on the row', async ({ page, request }, info) => {
    await answerWith(page, () => ({ names: NAMES, scale: 1 }));
    uid = await createBoard(request, `Tap ${info.project.name} ${crypto.randomUUID()}`, [
      line('p-1', 'List', [0, 0, 12, 6], { mode: 'list' }),
    ]);
    await page.goto(boardUrl(uid));
    await drawn(page, 1);
    await page.getByRole('button', { name: 'Edit board' }).tap();
    const p = panel(page, 'List');
    await swatch(p, 'cart').tap();
    const d = picker(page, 'cart');
    await d.locator('[data-token="series-3"]').tap();
    await expect(d.getByRole('radio', { name: 'Green' })).toBeChecked();
    expect(await rowColour(p, 'cart')).toBe(await token(page, '--series-3'));
    await expect(
      p.locator('[data-row-button]').filter({ hasText: 'cart' }),
      'the row isolates nothing',
    ).toHaveAttribute('aria-pressed', 'false');
  });
});

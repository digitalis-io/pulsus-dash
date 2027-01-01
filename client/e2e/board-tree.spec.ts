/**
 * The boards in the left menu as a tree of folders (#877, IA-006, IA-021), on the stub:
 * `e2e:board-tree`, `e2e:board-tree-selection`, `e2e:board-tree-layout`, `e2e:board-tree-narrow`.
 * Chromium only (`chromiumOnly`): the other engines follow in #462.
 */
import { expect, test, type Page } from '@playwright/test';
import {
  currentRows,
  DEEP,
  flat,
  item,
  menu,
  openTree,
  rowOf,
  seedTree,
  tree,
} from './boardTreeKit.ts';
import { open } from './helpers.ts';
import { decodePng } from './png.ts';

const path = (page: Page): string => new URL(page.url()).pathname;

test.describe('e2e:board-tree', () => {
  test('open, reload, a board by click and by keyboard, Back', async ({ page }) => {
    await seedTree(page, DEEP);
    await openTree(page, '/t/demo/boards?from=now-6h&to=now&refresh=off');
    await expect(item(page, 'Kafka')).toHaveCount(0);
    await rowOf(page, 'Infrastructure').click();
    await rowOf(page, 'Kafka').click();
    await page.reload();
    await expect(item(page, 'Topics')).toBeVisible();
    await rowOf(page, 'Topics').click();
    await expect.poll(() => path(page)).toBe('/t/demo/board/k-3');
    expect(new URL(page.url()).searchParams.get('from')).toBe('now-6h');
    await expect.poll(() => currentRows(page)).toEqual(['row Topics']);
    await item(page, 'Topics').focus();
    await page.keyboard.press('ArrowUp');
    await expect(item(page, 'Throughput')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => path(page)).toBe('/t/demo/board/k-4');
    await page.goBack();
    await expect.poll(() => currentRows(page)).toEqual(['row Topics']);
  });

  test('a middle click opens a tab; keys of the page stay out of the tree', async ({
    page,
    context,
  }) => {
    await seedTree(page, DEEP);
    await openTree(page, '/t/demo/boards?from=now-1h&to=now&refresh=off');
    const tab = context.waitForEvent('page');
    await rowOf(page, 'Release health').click({ button: 'middle' });
    expect(new URL((await tab).url()).pathname).toBe('/t/demo/board/t-1');
    expect(path(page)).toBe('/t/demo/boards');
    await item(page, 'Shop').focus();
    await page.keyboard.press('-');
    expect(new URL(page.url()).searchParams.get('from')).toBe('now-1h');
  });

  test('a row’s menu and its dialog by the keyboard alone', async ({ page }) => {
    await seedTree(page, DEEP, ['infra']);
    await openTree(page, '/t/demo/admin');
    await item(page, 'Infrastructure').focus();
    await page.keyboard.press('ArrowDown');
    await expect(item(page, 'Kafka')).toBeFocused();
    await page.keyboard.press('Shift+F10');
    await expect(page.getByRole('menuitem', { name: 'New board here' })).toBeFocused();
    for (const name of [
      'New folder here',
      'Import dashboards here…',
      'Show on the Boards page',
      'Rename',
      'Move to…',
    ]) {
      await page.keyboard.press('ArrowDown');
      await expect(page.getByRole('menuitem', { name })).toBeFocused();
    }
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Move “Kafka”' });
    await dialog.getByRole('treeitem', { name: 'Infrastructure' }).focus();
    await page.keyboard.press('End');
    // Above Personal.
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);
    // Shop is closed: it has the focus of the folder that went into it.
    await expect(item(page, 'Shop')).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect(item(page, 'Kafka')).toBeFocused();
    await expect(item(page, 'Kafka')).toHaveAttribute('aria-level', '3');
  });

  test('folders: make, move into, rename, delete', async ({ page }) => {
    await seedTree(page, DEEP);
    await openTree(page, '/t/demo/boards');
    const dialog = page.getByRole('dialog');
    await page.getByRole('button', { name: 'New board or folder' }).click();
    await page.getByRole('menuitem', { name: 'New folder' }).click();
    await dialog.getByRole('textbox', { name: 'Name' }).fill('Reviews');
    await page.keyboard.press('Enter');
    await expect(item(page, 'Reviews')).toBeFocused();

    await rowOf(page, 'Release health').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Move to…' }).click();
    await dialog.getByRole('treeitem', { name: 'Reviews', exact: true }).click();
    await dialog.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(menu(page).getByRole('status')).toHaveText('Moved “Release health” to Reviews');
    await rowOf(page, 'Reviews').click();
    await expect(item(page, 'Reviews').getByRole('treeitem')).toHaveCount(1);

    await item(page, 'Reviews').focus();
    await page.keyboard.press('F2');
    await dialog.getByRole('textbox', { name: 'Name' }).fill('Weekly');
    await page.keyboard.press('Enter');
    await expect(item(page, 'Weekly')).toBeFocused();
    await page.keyboard.press('Delete');
    await expect(dialog).toContainText('Its 1 board moves to “Shared”. No board is deleted.');
    await dialog.getByRole('button', { name: 'Delete folder' }).click();
    await expect(item(page, 'Weekly')).toHaveCount(0);
    await expect(item(page, 'Release health')).toHaveAttribute('aria-level', '2');
  });
});

/** The fill of every row of the menu that has one, by its text: the sliding fill counts too. */
const fills = (page: Page): Promise<string[]> =>
  menu(page).evaluate((nav) => {
    const clear = (e: Element): boolean =>
      getComputedStyle(e).backgroundColor === 'rgba(0, 0, 0, 0)';
    const out = [...nav.querySelectorAll('a, [data-tree-row]')]
      .filter((e) => !clear(e))
      .map((e) => e.textContent);
    const slide = nav.querySelector(':scope > span[aria-hidden="true"]');
    if (slide !== null && getComputedStyle(slide).opacity !== '0' && !clear(slide)) {
      const y = slide.getBoundingClientRect().top;
      const under = [...nav.querySelectorAll('a')].find(
        (a) => Math.abs(a.getBoundingClientRect().top - y) < 2,
      );
      out.push(`slide ${under?.textContent ?? 'nowhere'}`);
    }
    return out;
  });

/** Rows of pixels outside the tree with the fill of the current row (`rgb` ± 6). */
async function filledOutside(page: Page, rgb: readonly number[]): Promise<number> {
  const nav = menu(page);
  const img = decodePng(await nav.screenshot());
  const [from, to] = await nav.evaluate((n) => {
    const area = n.querySelector('[data-tree-area]')?.getBoundingClientRect();
    const top = n.getBoundingClientRect().top;
    return [(area?.top ?? 0) - top, (area?.bottom ?? 0) - top];
  });
  let rows = 0;
  for (let y = 0; y < img.h; y++) {
    if (y >= from && y < to) continue;
    let hit = 0;
    for (let x = 0; x < img.w; x++) {
      const at = (y * img.w + x) * 4;
      if (rgb.every((c, i) => Math.abs((img.px[at + i] ?? 0) - c) <= 6)) hit += 1;
    }
    if (hit > img.w / 2) rows += 1;
  }
  return rows;
}

test.describe('e2e:board-tree-selection', () => {
  test('one fill, also with the current row scrolled out; PromQL then has it alone', async ({
    page,
  }) => {
    await seedTree(page, flat(30));
    await openTree(page, '/t/demo/board/m-14');
    await expect.poll(() => fills(page)).toEqual(['Board 014']);
    const rgb = await rowOf(page, 'Board 014').evaluate(
      (e) => getComputedStyle(e).backgroundColor.match(/\d+/g)?.slice(0, 3).map(Number) ?? [],
    );
    expect(rgb).toHaveLength(3);
    for (const to of ['Board 029', 'Board 000']) {
      await rowOf(page, to).scrollIntoViewIfNeeded();
      await expect(rowOf(page, 'Board 014')).not.toBeInViewport();
      expect(await fills(page)).toEqual(['Board 014']);
      expect(await filledOutside(page, rgb)).toBe(0);
    }
    await menu(page).getByRole('link', { name: 'PromQL metrics' }).click();
    await expect.poll(() => currentRows(page)).toEqual(['PromQL metrics']);
    await expect.poll(() => fills(page)).toEqual(['slide PromQL metrics']);
    // Once it has faded in.
    await expect.poll(() => filledOutside(page, rgb)).toBeGreaterThan(20);
  });

  test('a board in closed folders, below the rows in view: its row comes into view', async ({
    page,
  }) => {
    const many = flat(30);
    const seed = {
      folders: [
        ['z', 'Zone'],
        ['zz', 'Inner', 'z'],
        ...Array.from({ length: 24 }, (_, i) => [`f-${String(i)}`, `Folder ${String(i)}`] as const),
      ] as const,
      boards: [
        ...many.boards,
        ...many.boards.map(([uid, title]) => [`z${uid}`, `Zone ${title}`, 'zz'] as const),
      ],
    };
    await seedTree(page, seed);
    // From a link.
    await openTree(page, '/t/demo/board/zm-20');
    await expect.poll(() => currentRows(page)).toEqual(['row Zone Board 020']);
    await expect(rowOf(page, 'Zone Board 020')).toBeInViewport({ ratio: 1 });
    // Within the app, with its folders closed again: Back to the board from another.
    await rowOf(page, 'Board 029').scrollIntoViewIfNeeded();
    await rowOf(page, 'Board 029').click();
    await expect.poll(() => currentRows(page)).toEqual(['row Board 029']);
    await rowOf(page, 'Zone').scrollIntoViewIfNeeded();
    await rowOf(page, 'Zone').click();
    await expect(item(page, 'Zone Board 020')).toHaveCount(0);
    await page.goBack();
    await expect.poll(() => currentRows(page)).toEqual(['row Zone Board 020']);
    await expect(rowOf(page, 'Zone Board 020')).toBeInViewport({ ratio: 1 });
    // With Boards closed meanwhile: as it opens.
    await page.goForward();
    await rowOf(page, 'Zone').scrollIntoViewIfNeeded();
    await rowOf(page, 'Zone').click();
    await menu(page).getByRole('button', { name: 'List of boards' }).click();
    await page.goBack();
    await menu(page).getByRole('button', { name: 'List of boards' }).click();
    await expect.poll(() => currentRows(page)).toEqual(['row Zone Board 020']);
    await expect(rowOf(page, 'Zone Board 020')).toBeInViewport({ ratio: 1 });
  });

  test('a click on a row in view leaves the list where it is', async ({ page }) => {
    await seedTree(page, flat(40));
    await openTree(page, '/t/demo/board/m-20');
    await expect(rowOf(page, 'Board 020')).toBeInViewport({ ratio: 1 });
    const area = tree(page).locator('xpath=ancestor::*[@data-tree-area]');
    const at = await area.evaluate((e) => e.scrollTop);
    expect(at).toBeGreaterThan(0);
    // Two rows from the middle, up and down.
    for (const name of ['Board 018', 'Board 022']) {
      await rowOf(page, name).click();
      await expect.poll(() => currentRows(page)).toEqual([`row ${name}`]);
      expect(await area.evaluate((e) => e.scrollTop)).toBe(at);
    }
  });

  test('a folder opened above: fill and row are one box in every frame', async ({ page }) => {
    await seedTree(page, DEEP);
    await openTree(page, '/t/demo/board/t-1');
    await expect.poll(() => currentRows(page)).toEqual(['row Release health']);
    // Its fill has faded in: an opaque colour has no alpha.
    await expect
      .poll(() =>
        rowOf(page, 'Release health').evaluate((e) => getComputedStyle(e).backgroundColor),
      )
      .toMatch(/^rgb\(/);
    await page.evaluate(() => {
      const w = window as unknown as { __frames: number[][] };
      w.__frames = [];
      const end = performance.now() + 700;
      // After the frame is painted: a frame callback itself runs before the frame's layout work.
      const read = (): void => {
        const nav = document.querySelector('aside nav');
        const row = nav?.querySelector('[role=treeitem][aria-current=page] > [data-tree-row]');
        const box = row?.getBoundingClientRect();
        const marked = [...(nav?.querySelectorAll('a, [data-tree-row]') ?? [])].filter(
          (e) => getComputedStyle(e).backgroundColor !== 'rgba(0, 0, 0, 0)' && !e.matches(':hover'),
        );
        const own = marked.filter((e) => e === row).length;
        w.__frames.push([box?.top ?? -1, own, nav?.hasAttribute('data-indicator') ? 1 : 0]);
        if (performance.now() < end) requestAnimationFrame(() => setTimeout(read, 0));
      };
      read();
    });
    await rowOf(page, 'Infrastructure').click();
    await page.waitForTimeout(800);
    const frames = await page.evaluate(
      () => (window as unknown as { __frames: number[][] }).__frames,
    );
    // It moved in steps, not at once, always with its own fill and never with a second one.
    expect(new Set(frames.map((f) => f[0])).size).toBeGreaterThan(3);
    expect(frames.every((f) => f[1] === 1 && f[2] === 0)).toBe(true);
  });

  test('a closed folder over the current board: Boards has the fill, the folder the softer mark', async ({
    page,
  }) => {
    await seedTree(page, DEEP);
    await openTree(page, '/t/demo/board/k-3');
    await expect.poll(() => currentRows(page)).toEqual(['row Topics']);
    await rowOf(page, 'Infrastructure').click();
    await page.mouse.move(700, 500);
    await expect.poll(() => currentRows(page)).toEqual(['Boards']);
    await expect.poll(() => fills(page)).toEqual(['Infrastructure', 'slide Boards']);
    await page.reload();
    await tree(page).waitFor();
    await expect.poll(() => currentRows(page)).toEqual(['Boards']);
    await expect(item(page, 'Topics')).toHaveCount(0);
  });
});

/** Every entry that is always there. */
const FIXED = [
  'PromQL metrics',
  'LogQL logs',
  'Service map',
  'History',
  'Rules',
  'Silences',
  'Routing',
  'Contact points',
  'Admin',
];

test.describe('e2e:board-tree-layout', () => {
  for (const n of [30, 300]) {
    for (const [width, height] of [
      [1440, 900],
      [1280, 640],
    ] as const) {
      test(`${String(n)} boards at ${String(width)}×${String(height)}: Query and Alerts in view, no shift`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height });
        await seedTree(page, flat(n));
        await openTree(page, '/t/demo/boards');
        for (const name of FIXED)
          await expect(menu(page).getByRole('link', { name })).toBeInViewport({ ratio: 1 });
        // The second visit keeps the tree's space until it is in.
        await page.addInitScript(() => {
          const w = window as unknown as { __tops: number[] };
          w.__tops = [];
          const read = (): void => {
            const at = document.querySelector('aside nav a[href*="/query/promql"]');
            if (at !== null) w.__tops.push(at.getBoundingClientRect().top);
            requestAnimationFrame(read);
          };
          read();
        });
        await page.reload();
        await tree(page).waitFor();
        await page.waitForTimeout(500);
        const tops = await page.evaluate(() => (window as unknown as { __tops: number[] }).__tops);
        expect(tops.length).toBeGreaterThan(5);
        expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(1);
      });
    }
  }

  test('two more entries at 1280×640: all in view, and three rows of the tree', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 640 });
    await seedTree(page, flat(300));
    // Before the menu measures itself: what a page of its own under Query will add.
    await page.addInitScript(() => {
      new MutationObserver((_, o) => {
        const row = document.querySelector('aside nav a[href*="/query/logql"]')?.closest('li');
        if (row == null) return;
        o.disconnect();
        for (let i = 0; i < 2; i++) row.after(row.cloneNode(true));
      }).observe(document, { childList: true, subtree: true });
    });
    await openTree(page, '/t/demo/boards');
    await expect(menu(page).getByRole('link', { name: 'LogQL logs' })).toHaveCount(3);
    // The menu counts its entries when what it shows changes.
    await menu(page).getByRole('link', { name: 'Rules' }).click();
    await expect.poll(() => path(page)).toBe('/t/demo/alerts/rules');
    for (const name of FIXED)
      for (const link of await menu(page).getByRole('link', { name }).all())
        await expect(link).toBeInViewport({ ratio: 1 });
    const rows = await page
      .locator('[data-tree-area]')
      .evaluate((e) => e.clientHeight / (e.querySelector('[data-tree-row]')?.clientHeight ?? 1));
    expect(rows).toBeGreaterThanOrEqual(3);
  });
});

test.describe('e2e:board-tree-narrow', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('five levels: nothing sideways, long names cut, targets, a long press', async ({
    page,
    context,
  }) => {
    await seedTree(page, DEEP);
    await open(page, '/t/demo/board/k-1');
    await page.getByRole('button', { name: 'Open menu' }).click();
    await expect.poll(() => currentRows(page)).toEqual(['row Consumer lag by partition and group']);
    const m = await tree(page).evaluate((t) => ({
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      nav: (t.closest('nav')?.scrollWidth ?? 0) - (t.closest('nav')?.clientWidth ?? 0),
      out: [...t.querySelectorAll('[data-tree-row]')].filter(
        (r) => r.getBoundingClientRect().right > (t.closest('aside')?.clientWidth ?? 0) + 0.5,
      ).length,
      small: [...t.querySelectorAll('[data-tree-row], [data-tree-more]')].filter((r) => {
        const b = r.getBoundingClientRect();
        return b.width < 24 || b.height < 24;
      }).length,
    }));
    expect(m).toEqual({ doc: 0, nav: 0, out: 0, small: 0 });
    const cut = await item(page, 'Consumer lag by partition and group')
      .locator('span', { hasText: 'Consumer' })
      .last()
      .evaluate((e) => [e.scrollWidth > e.clientWidth, getComputedStyle(e).textOverflow]);
    expect(cut).toEqual([true, 'ellipsis']);

    const box = await rowOf(page, 'Kafka').boundingBox();
    if (box === null) throw new Error('no row');
    const cdp = await context.newCDPSession(page);
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await expect(page.getByRole('menu', { name: 'Actions for Kafka' })).toBeVisible();
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(page.getByRole('menu', { name: 'Actions for Kafka' })).toBeVisible();
    await expect(item(page, 'Kafka')).toHaveAttribute('aria-expanded', 'true');
  });
});

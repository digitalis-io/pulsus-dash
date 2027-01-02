/**
 * `e2e:service-map` (SRF-087, T23-047): the map of calls on the stub: opened from the menu, boxes and lines pressed, by pointer and by
 * keys alone, nothing moves but what has to, 264 boxes joined, a phone, and no finding of axe.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { animationsDone, open, searchOf } from './helpers.ts';

const TIME = 'from=2026-11-18T13:35:00.000Z&to=2026-11-18T14:35:00.000Z&refresh=off';
const PAGE = (more = ''): string => `/t/demo/query/traceql/map?${TIME}${more}`;

const map = (page: Page) => page.getByRole('group', { name: /^Map of calls/ });
const side = (page: Page) => page.getByRole('complementary', { name: 'On the map' });
const box = (page: Page, name: string) => map(page).getByRole('button', { name: `${name},` });
const sentence = (page: Page) => page.locator('main').getByRole('heading', { level: 2 }).first();

async function shown(page: Page, more = ''): Promise<void> {
  await open(page, PAGE(more));
  await expect(map(page)).toBeVisible();
}

/** Where each box is. */
const places = (page: Page) =>
  map(page)
    .locator('[data-box]')
    .evaluateAll((all) =>
      all.map((b) => {
        const r = b.getBoundingClientRect();
        return [(b as HTMLElement).dataset['box'], r.x, r.y, r.width, r.height] as const;
      }),
    );

test.describe('e2e:service-map', () => {
  test('from the menu: who fails and who waits; a box tells its numbers and leads on, and nothing moves', async ({
    page,
  }) => {
    await open(page, `/t/demo/boards?${TIME}`);
    await page.getByRole('link', { name: 'Service map' }).click();
    await expect(sentence(page)).toHaveText(/made-up-fraud fails 27 % of its calls\./);
    const was = await places(page);
    await box(page, 'made-up-fraud').click();
    await expect(side(page).getByRole('heading', { name: 'made-up-fraud' })).toBeVisible();
    expect(searchOf(page)['focus']).toBe('"made-up-fraud"');
    expect(await places(page)).toEqual(was);
    // Each box is whole, and none lies on another.
    for (const [i, [, x, y, w, h]] of was.entries())
      for (const [, x2, y2, w2, h2] of was.slice(i + 1))
        expect(x + w <= x2 || x2 + w2 <= x || y + h <= y2 || y2 + h2 <= y).toBe(true);
    await side(page).getByRole('link', { name: 'Its logs' }).click();
    await expect(page).toHaveURL(/query\/logql/);
    await page.goBack();
    await expect(side(page).getByRole('heading', { name: 'made-up-fraud' })).toBeVisible();
  });

  test('a press on a line tells its calls, a press beside it lets go', async ({ page }) => {
    await shown(page);
    // Where its share of failures stands.
    const chip = await page
      .locator('[data-map] span', { hasText: /^27 %$/ })
      .first()
      .boundingBox();
    if (chip === null) throw new Error('no line');
    await page.mouse.click(chip.x + chip.width / 2, chip.y + chip.height / 2);
    await expect(
      side(page).getByRole('heading', { name: 'made-up-payments calls made-up-fraud' }),
    ).toBeVisible();
    const m = await map(page).boundingBox();
    if (m === null) throw new Error('no map');
    await page.mouse.click(m.x + 4, m.y + m.height - 4);
    await expect(side(page).getByRole('textbox')).toBeVisible();
  });

  for (const width of [1440, 1000, 390])
    test(`the shares of failing calls lie on no name, and not on each other, at ${String(width)} px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await shown(page);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const rects = (what: string) =>
        map(page)
          .locator(what)
          .evaluateAll((all) =>
            all.map((e) => {
              const r = e.getBoundingClientRect();
              return { text: e.textContent, x: r.x, y: r.y, right: r.right, bottom: r.bottom };
            }),
          );
      const shares = await rects('[data-chip]');
      expect(shares.length).toBeGreaterThan(1);
      const names = await rects('[data-box] > b > *, [data-box] > small > *');
      for (const [i, c] of shares.entries())
        for (const n of [...names, ...shares.slice(i + 1)])
          expect(
            c.right <= n.x || n.right <= c.x || c.bottom <= n.y || n.bottom <= c.y,
            `${c.text} on ${n.text}`,
          ).toBe(true);
    });

  test('by keys alone: in, along the calls, its facts, the table, another attribute', async ({
    page,
  }) => {
    await shown(page);
    await page.keyboard.press('/');
    await page.keyboard.type('fraud');
    await page.keyboard.press('Enter');
    await expect(box(page, 'made-up-fraud')).toHaveAttribute('aria-pressed', 'true');
    await box(page, 'made-up-fraud').focus();
    await page.keyboard.press('ArrowLeft');
    await expect(box(page, 'made-up-payments')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(side(page).getByRole('heading', { name: 'made-up-payments' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(side(page).getByRole('textbox')).toBeVisible();
    await page.keyboard.press('Shift+T');
    await expect(page.getByRole('grid', { name: 'Boxes' }).getByRole('row').nth(1)).toContainText(
      'made-up-fraud',
    );
    await page.keyboard.press('Shift+T');
    await page.getByRole('button', { name: /^Told apart by/ }).focus();
    await page.keyboard.press('Enter');
    // It opens ready to type in.
    await expect(page.getByRole('searchbox', { name: 'Find an attribute' })).toBeFocused();
    await page.keyboard.type('pod');
    await page.keyboard.press('Enter');
    await expect(page.getByText('264 k8s.pod.name')).toBeVisible();
    expect(await map(page).locator('[data-box]').count()).toBeLessThanOrEqual(60);
  });

  test('264 boxes: a joined one opens, and what was single stays where it was', async ({
    page,
  }) => {
    await shown(page, '&by=resource.k8s.pod.name');
    await box(page, 'made-up-cart').click();
    await side(page)
      .getByRole('button', { name: /^made-up-cart-04/ })
      .click();
    await expect(box(page, 'made-up-cart-04')).toHaveAttribute('aria-pressed', 'true');
    await side(page).getByRole('button', { name: 'Only its neighbours' }).click();
    await expect.poll(() => map(page).locator('[data-box]').count()).toBeLessThan(12);
    await page.getByRole('button', { name: 'Show the whole map' }).click();
    await expect(box(page, 'made-up-cart-04')).toBeVisible();
  });

  test('only what is looked at moves, and nothing under reduced motion', async ({ page }) => {
    // Frames of the lines: how often their canvas is cleared.
    await page.addInitScript(() => {
      const w = window as unknown as { __n: number };
      w.__n = 0;
      // eslint-disable-next-line @typescript-eslint/unbound-method -- it is called with its own `this`
      const clear = CanvasRenderingContext2D.prototype.clearRect;
      CanvasRenderingContext2D.prototype.clearRect = function (...a) {
        w.__n += 1;
        clear.apply(this, a);
      };
    });
    const frames = async (): Promise<number> => {
      const n = () => page.evaluate(() => (window as unknown as { __n: number }).__n);
      const from = await n();
      await page.waitForTimeout(600);
      return (await n()) - from;
    };
    await shown(page);
    await page.mouse.move(2, 2);
    await page.waitForTimeout(300);
    expect(await frames()).toBe(0);
    await box(page, 'made-up-cart').hover();
    expect(await frames()).toBeGreaterThan(5);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.waitForTimeout(100);
    expect(await frames()).toBeLessThanOrEqual(1);
  });

  for (const theme of ['dark', 'light'] as const)
    test(`axe finds nothing, ${theme}`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      // What steps back behind a chosen box is pale on purpose, and is whole again with Escape.
      const found = async (without: string[] = []) => {
        await animationsDone(page);
        const axe = new AxeBuilder({ page }).include('main');
        for (const w of without) axe.exclude(w);
        const { violations } = await axe.analyze();
        return violations.map((v) => `${v.id}: ${v.nodes.map((x) => x.html).join(' ')}`);
      };
      await shown(page);
      await page.mouse.move(2, 2);
      expect(await found()).toEqual([]);
      await box(page, 'made-up-fraud').click();
      await expect(side(page).getByRole('heading', { name: 'made-up-fraud' })).toBeVisible();
      await page.mouse.move(2, 2);
      expect(await found(['[data-dim]'])).toEqual([]);
      await page.keyboard.press('Shift+T');
      await expect(page.getByRole('grid')).toBeVisible();
      expect(await found()).toEqual([]);
      await shown(page, '&by=resource.k8s.pod.name');
      await page.mouse.move(2, 2);
      expect(await found()).toEqual([]);
    });

  test('on a phone the map scrolls within its card, and nothing is wider than the window', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await shown(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    // Chosen in the list below it, a box is brought into the map's sight, and the page stays.
    await side(page)
      .getByRole('button', { name: /^made-up-stock-db/ })
      .click();
    await expect(side(page).getByRole('heading', { name: 'made-up-stock-db' })).toBeInViewport();
    await map(page).evaluate((el) => {
      el.parentElement?.scrollIntoView({ block: 'start' });
    });
    await expect(box(page, 'made-up-stock-db')).toBeInViewport({ ratio: 1 });
  });

  test('on a phone a press on a box is answered in sight, and leads to all about it', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await shown(page);
    await box(page, 'made-up-edge').click();
    const foot = page.getByRole('button', { name: /^made-up-edge .*Show all about it$/ });
    await expect(foot).toBeInViewport({ ratio: 1 });
    await foot.click();
    await expect(side(page).getByRole('heading', { name: 'made-up-edge' })).toBeInViewport();
  });

  test('a filtered map leads to requests that the next page finds', async ({ page }) => {
    const q = encodeURIComponent('{ resource.service.name = "made-up-checkout" }');
    await shown(page, `&q=${q}&focus="made-up-fraud"`);
    await side(page).getByRole('link', { name: 'Its traces' }).click();
    await expect(page.locator('main a[data-row]').first()).toBeVisible();
  });
});

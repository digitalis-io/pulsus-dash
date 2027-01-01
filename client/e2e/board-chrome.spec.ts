/**
 * `e2e:board-chrome` (#282 Part 2a §4.3; VL-004, VL-017, T08-019): board panels are elevated
 * cards with 8 px corners and 36 px headers; a failing stat panel takes the failing ring and glow,
 * its tag in the header and a count in the board's status line; the Edit toolbar is a tray and the
 * edited panel takes an accent outline; forced colours draw the borders.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { colour } from '../src/styles/tokens.ts';
import { open, openUserMenu } from './helpers.ts';

type Theme = 'dark' | 'light';

const TRANSPARENT = 'rgba(0, 0, 0, 0)';

async function css(l: Locator, prop: string): Promise<string> {
  return l.evaluate((e, p) => getComputedStyle(e).getPropertyValue(p), prop);
}

/** `rgb(r, g, b)` of a `#RRGGBB` token, as computed styles print it. */
function rgbOf(theme: Theme, key: 'failing'): string {
  const hex = colour[theme][key];
  const b = (i: number): number => parseInt(hex.slice(i, i + 2), 16);
  return `rgb(${String(b(1))}, ${String(b(3))}, ${String(b(5))})`;
}

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

async function setLight(page: Page): Promise<void> {
  const menu = await openUserMenu(page);
  await menu.getByRole('menuitemradio', { name: 'Light' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.keyboard.press('Escape');
}

test.describe('e2e:board-chrome', () => {
  test('panel cards, the failing ring, the tag and the status line', async ({ page }) => {
    for (const theme of ['dark', 'light'] as const) {
      await open(page, '/t/demo/board/b-1');
      if (theme === 'light') await setLight(page);
      const panels = page.locator('[data-panel]');
      await expect(panels.first()).toBeVisible();
      for (const title of ['Request rate', 'Error ratio', 'Errors']) {
        const p = panel(page, title);
        expect(await css(p, 'border-top-left-radius'), `${theme} ${title} radius`).toBe('8px');
        expect(await css(p, 'box-shadow'), `${theme} ${title} shadow`).toContain('inset');
        const header = p.getByRole('heading', { level: 3 }).locator('xpath=../..');
        expect((await header.boundingBox())?.height, `${theme} ${title} header`).toBe(36);
      }
      const ratio = panel(page, 'Error ratio');
      await expect(ratio).toHaveAttribute('data-stat-state', 'failing');
      await expect.poll(() => css(ratio, 'box-shadow')).toContain(rgbOf(theme, 'failing'));
      const tag = ratio.locator('[data-stat-chip] > [data-state]');
      await expect(tag).toHaveAttribute('data-state', 'failing');
      expect(await css(tag, 'border-top-left-radius'), `${theme} tag radius`).toBe('3px');
      await expect(page.locator('[data-board-health]')).toHaveText(/1 panel failing/);
    }
  });

  test('the Edit tray and the edited panel outline', async ({ page }) => {
    await open(page, '/t/demo/board/b-1');
    await page.getByRole('button', { name: 'Edit board' }).click();
    const tray = page.locator('[role="group"][data-mode="edit"]');
    await expect(tray).toBeVisible();
    expect(await css(tray, 'border-top-left-radius')).toBe('8px');
    await page.getByRole('button', { name: 'Panel menu: Request rate' }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    await page.getByRole('dialog', { name: 'Edit panel' }).waitFor();
    const rate = panel(page, 'Request rate');
    await expect(rate).toHaveAttribute('data-selected', '');
    expect(await css(rate, 'outline-width')).toBe('3px');
    expect(await css(rate, 'outline-style')).toBe('solid');
  });

  test('forced colours draw the borders', async ({ page }) => {
    await page.emulateMedia({ forcedColors: 'active' });
    await open(page, '/t/demo/board/b-1');
    if (!(await page.evaluate(() => matchMedia('(forced-colors: active)').matches))) return;
    const ratio = panel(page, 'Error ratio');
    await expect(ratio).toHaveAttribute('data-stat-state', 'failing');
    expect(await css(ratio, 'border-top-width')).toBe('2px');
    for (const title of ['Request rate', 'Errors']) {
      expect(await css(panel(page, title), 'border-top-color'), title).not.toBe(TRANSPARENT);
    }
  });

  test('forced colours show the icons', async ({ page }) => {
    await page.emulateMedia({ forcedColors: 'active' });
    await open(page, '/t/demo/board/b-1');
    /** How much of a picture stands out from its ground: 0 is an empty box. */
    const drawn = async (button: Locator): Promise<number> => {
      const icon = button.locator('span[aria-hidden="true"]').first();
      const png = (await icon.screenshot()).toString('base64');
      return page.evaluate(async (data) => {
        const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
        const image = await createImageBitmap(new Blob([bytes]));
        const canvas = new OffscreenCanvas(image.width, image.height);
        const draw = canvas.getContext('2d');
        draw?.drawImage(image, 0, 0);
        const px = draw?.getImageData(0, 0, image.width, image.height).data ?? [];
        const light = (i: number): number => (px[i] ?? 0) + (px[i + 1] ?? 0) + (px[i + 2] ?? 0);
        let n = 0;
        for (let i = 0; i < px.length; i += 4) if (Math.abs(light(i) - light(0)) > 300) n += 1;
        return n / (px.length / 4);
      }, png);
    };
    for (const name of [
      /^(Collapse|Expand) sidebar$/,
      'Refresh now',
      /^Panel menu: Request rate/,
    ]) {
      const button = page.getByRole('button', { name }).first();
      await button.hover();
      const share = await drawn(button);
      expect(share, String(name)).toBeGreaterThan(0.03);
      expect(share, String(name)).toBeLessThan(0.7);
    }
  });

  /** The ground of a picture, and the system's colour that it must have. */
  const iconColour = (button: Locator, system: string): Promise<[string, string]> =>
    button.evaluate((b, name) => {
      const icon = b.querySelector('span:not(:has(*))') ?? b;
      const probe = document.createElement('i');
      probe.style.cssText = `forced-color-adjust: none; color: ${name}`;
      b.append(probe);
      const colours: [string, string] = [
        getComputedStyle(icon).backgroundColor,
        getComputedStyle(probe).color,
      ];
      probe.remove();
      return colours;
    }, system);

  for (const scheme of ['dark', 'light'] as const) {
    test(`forced colours, ${scheme}: an icon on a ground of its own has the colour for that`, async ({
      page,
    }) => {
      await page.emulateMedia({ forcedColors: 'active', colorScheme: scheme });
      await open(page, '/t/demo/boards');
      for (const name of ['Filter boards', 'New board or folder', 'List of boards']) {
        const button = page.getByRole('complementary').getByRole('button', { name });
        const [is, wanted] = await iconColour(button, 'HighlightText');
        expect(is, name).toBe(wanted);
      }
      await open(page, '/t/demo/board/b-1');
      await page.getByRole('button', { name: 'Edit board' }).click();
      const [tags, text] = await iconColour(
        page.getByRole('button', { name: /^Tags/ }),
        'ButtonText',
      );
      expect(tags).toBe(text);
      await page.getByRole('button', { name: /^Panel menu: Request rate/ }).click();
      await page.getByRole('menuitem', { name: 'Edit panel' }).click();
      const editor = page.getByRole('dialog', { name: 'Edit panel' });
      await editor.getByRole('button', { name: 'Add override' }).click();
      const card = editor.getByRole('group', { name: /^Override 1/ });
      await card.getByRole('combobox', { name: 'Name' }).fill('mail');
      await page.keyboard.press('Escape');
      await card.getByRole('button', { name: 'Add property' }).click();
      await page.getByRole('menuitem', { name: 'Colour' }).click();
      const token = card.locator('[data-token="series-6"]');
      await token.click();
      const [tick, canvas] = await iconColour(token, 'Canvas');
      expect(tick).toBe(canvas);
    });
  }

  // #287: the line legend showed its header but clipped its rows (the 40 % cap resolved against
  // the legend's own auto track, so the legend scrolled its table under the header). Every drawn
  // series has a row that is on screen: the topmost element at its centre is inside it.
  test('the b-1 line legend shows a row per series', async ({ page }) => {
    await open(page, '/t/demo/board/b-1');
    const legend = panel(page, 'Request rate').locator('[data-panel-legend="table"]');
    const rows = legend.locator('tbody tr');
    await expect(rows).toHaveCount(3);
    for (let i = 0; i < 3; i++) {
      const row = rows.nth(i);
      await expect(row).toContainText(`stub_metric{series="${String(i)}"}`);
      const shown = await row.evaluate((e) => {
        const r = e.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return hit !== null && e.contains(hit);
      });
      expect(shown, `row ${String(i)} is on screen`).toBe(true);
      const values = (await row.locator('td').allInnerTexts()).slice(-3);
      for (const v of values) expect(v.trim()).toMatch(/^\d/);
    }
  });
});

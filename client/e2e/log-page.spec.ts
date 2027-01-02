/**
 * The LogQL page in a browser, on the stub (SRF-035, SRF-081, T09 §4.10): what jsdom can't show. The changed part of the
 * text lights up and goes out, Only and Not come on hover and focus without moving anything, the fields are a sheet on a
 * phone, and axe finds nothing in the page's states.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { animationsDone, axeSerious, LOGS_RESULT, open, searchOf } from './helpers.ts';

const q = (page: Page) => searchOf(page)['q'];
const box = (page: Page) => page.getByRole('combobox', { name: 'Search the logs' });
const grid = (page: Page) => page.getByRole('grid', { name: 'Fields and their values' });
const rows = (page: Page) =>
  page.getByRole('list', { name: 'Log lines' }).locator('[data-log-row]');

async function violations(page: Page): Promise<string[]> {
  await animationsDone(page);
  return axeSerious(page);
}

async function result(page: Page): Promise<void> {
  await open(page, LOGS_RESULT);
  await expect(rows(page)).toHaveCount(30);
  await expect(grid(page)).toBeVisible();
}

test.describe('e2e:log-page', () => {
  test('a click changes the text, which lights up, and Back undoes it', async ({ page }) => {
    await result(page);
    const value = page.locator('[data-field="status"]').getByRole('row').filter({ hasText: '504' });
    const only = value.getByRole('button', { name: 'Only status 504' });
    await expect(only).toBeHidden();
    const before = await value.boundingBox();
    await value.hover();
    await expect(only).toBeVisible();
    expect(await value.boundingBox()).toEqual(before);
    await only.click();
    await expect(page.locator('.cm-lit').first()).toBeVisible();
    await expect.poll(() => q(page)).toBe('{service_name="stub"} | json | status="504"');
    await expect(page.locator('.cm-lit')).toHaveCount(0);
    await page.goBack();
    await expect.poll(() => q(page)).toBe('{service_name="stub"}');
    await expect(page.getByRole('textbox', { name: 'LogQL query' })).toHaveText(
      '{service_name="stub"}',
    );
  });

  test('values that are taken in are ticked, others stay, and every button is in the list', async ({
    page,
  }) => {
    await result(page);
    const pod = page.locator('[data-field="pod"]');
    const row = (name: string) => pod.getByRole('row').filter({ hasText: name });
    // Four fields are open at first, and this is none of them.
    await expect(pod.getByRole('checkbox')).toHaveCount(0);
    await pod.locator('[aria-expanded]').click();
    await row('stub-1').hover();
    await row('stub-1').getByRole('button', { name: 'Only pod stub-1' }).click();
    await expect.poll(() => q(page)).toBe('{service_name="stub", pod="stub-1"}');
    await expect(pod.getByRole('checkbox')).toHaveCount(3);
    await pod.getByRole('checkbox', { name: 'pod stub-2' }).click();
    await expect.poll(() => q(page)).toBe('{service_name="stub", pod=~"stub-1|stub-2"}');
    // Only the ticks show what is in force.
    await page.mouse.move(900, 600);
    await expect(pod.getByRole('button', { name: /^Only pod/ })).toHaveCount(0);
    await expect(pod.getByRole('checkbox', { checked: true })).toHaveCount(2);
    await row('stub-0').hover();
    await expect(row('stub-0').getByRole('button', { name: /^Not/ })).toHaveCount(0);
    const right = async (l: Locator) => {
      const b = await l.boundingBox();
      return b === null ? NaN : b.x + b.width;
    };
    await row('stub-1').hover();
    const only = await right(row('stub-1').getByRole('button', { name: 'Not pod stub-1' }));
    // Where the numbers end, before the row does.
    expect(only).toBeLessThan((await right(row('stub-1'))) - 4);
    expect(Math.abs(only - (await right(pod.locator('[aria-expanded]'))) + 6)).toBeLessThan(1.5);
    await page.goBack();
    await expect.poll(() => q(page)).toBe('{service_name="stub", pod="stub-1"}');
  });

  test('the signs of a query are shown as typed, and the suggestions wait for a key', async ({
    page,
  }) => {
    await result(page);
    await page.keyboard.press('/');
    await expect(box(page)).toBeFocused();
    const list = page.getByRole('listbox', { name: 'Suggestions' });
    await expect(list).toBeHidden();
    await box(page).click();
    await expect(list).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(list).toBeHidden();
    const drawn = (how: 'joined' | 'apart') =>
      page.evaluate(async (how) => {
        const c = document.createElement('canvas');
        [c.width, c.height] = [200, 40];
        const g = c.getContext('2d');
        if (g === null) throw new Error('no canvas');
        const e = document.createElement('i');
        e.style.fontFamily = 'var(--font-mono)';
        document.body.append(e);
        const face = getComputedStyle(e).fontFamily;
        e.remove();
        await document.fonts.load(`20px ${face}`);
        g.font = `20px ${face}`;
        // Apart, no two signs can join.
        const at = how === 'joined' ? [['!= =~ >= =>', 0]] : [];
        if (at.length === 0)
          Array.from('!= =~ >= =>').forEach((ch, k) => at.push([ch, k * g.measureText('0').width]));
        for (const [ch, x] of at) g.fillText(String(ch), Number(x), 30);
        return c.toDataURL();
      }, how);
    expect(await drawn('joined')).toBe(await drawn('apart'));
  });

  test('Undo in one go stays on the page, and what is typed right after Run is kept', async ({
    page,
  }) => {
    await open(page, '/t/demo/boards');
    await result(page);
    const value = page.locator('[data-field="status"]').getByRole('row').filter({ hasText: '504' });
    await value.hover();
    await value.getByRole('button', { name: 'Only status 504' }).click();
    await expect.poll(() => q(page)).toBe('{service_name="stub"} | json | status="504"');
    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur();
    });
    for (let i = 0; i < 4; i++) await page.keyboard.press('Control+z');
    await expect.poll(() => q(page)).toBe('{service_name="stub"}');
    expect(new URL(page.url()).pathname).toMatch(/\/query\/logql$/);
    const text = page.getByRole('textbox', { name: 'LogQL query' });
    await text.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' |= "a"');
    await page.keyboard.press('Control+Enter');
    await page.keyboard.type(' |~ "bcdefgh"', { delay: 15 });
    await expect.poll(() => q(page)).toBe('{service_name="stub"} |= "a"');
    await expect(text).toHaveText('{service_name="stub"} |= "a" |~ "bcdefgh"');
  });

  test('nothing jumps while other lines are read', async ({ page }) => {
    await result(page);
    const places = () =>
      page.evaluate(() =>
        ['[data-query]', '[data-explorer-results]', '[data-log-stream]'].map((s) => {
          const r = document.querySelector(s)?.getBoundingClientRect();
          return r === undefined ? null : [r.top, r.left, r.width, r.height].map(Math.round);
        }),
      );
    await box(page).fill('timeout');
    await box(page).press('Enter');
    await expect.poll(() => q(page)).toBe('{service_name="stub"} |= "timeout"');
    // Its chip is there at once; from then on nothing moves.
    await expect(page.getByRole('button', { name: 'Change “contains timeout”' })).toBeVisible();
    const before = await places();
    await expect(rows(page)).toHaveCount(30);
    expect(await places()).toEqual(before);
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`${theme}: axe on the suggestions, an opened field, a filter and the places`, async ({
      page,
    }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await result(page);
      await page.keyboard.press('/');
      await page.keyboard.type('s');
      await page.keyboard.press('ArrowDown');
      await expect(page.getByRole('listbox', { name: 'Suggestions' })).toBeVisible();
      expect(await violations(page)).toEqual([]);
      await page.keyboard.press('Escape');
      const head = page.locator('[data-field="status"]').locator('[aria-expanded]');
      await head.click();
      await expect(head).toHaveAttribute('aria-expanded', 'false');
      await head.click();
      await expect(head).toHaveAttribute('aria-expanded', 'true');
      // Not comes with the focus on its value, two steps to the right.
      await page
        .locator('[data-field="status"]')
        .getByRole('button', { name: /200/ })
        .first()
        .focus();
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowRight');
      await expect(page.getByRole('button', { name: 'Not status 200' })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect.poll(() => q(page)).toBe('{service_name="stub"} | json | status!="200"');
      await expect(rows(page)).toHaveCount(30);
      expect(await violations(page)).toEqual([]);
      await open(page, '/t/demo/query/logql');
      await expect(rows(page)).toHaveCount(30);
      expect(await violations(page)).toEqual([]);
    });
  }

  test('on a phone the fields are a sheet with Only and Not in sight', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('pulsus-dash.sidebar', 'collapsed');
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, LOGS_RESULT);
    await expect(rows(page).first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    // The text of a line has the width of the list, not what the level and the time leave of it.
    const text = await rows(page).first().locator('[data-log-line]').boundingBox();
    expect(text?.width).toBeGreaterThan(200);
    // Show and Display in one row, the filter in the next: the lines begin below two rows of tools.
    const topOf = async (selector: string) =>
      (await page.locator(selector).first().boundingBox())?.y ?? NaN;
    const tools = await topOf('[data-log-stream] > [data-compact]');
    expect((await topOf('[data-log-scroller]')) - tools).toBeLessThanOrEqual(80);
    const height = async () =>
      (await page.locator('[data-log-stream] > [data-compact]').boundingBox())?.height;
    await page.getByRole('radio', { name: 'Patterns' }).click();
    // Baseline and Sort are in Display: one row.
    await expect(page.getByRole('button', { name: /Baseline/ })).toHaveCount(0);
    await expect.poll(height).toBeLessThanOrEqual(44);
    await page.getByRole('button', { name: 'Display' }).click();
    await page.getByRole('menuitemradio', { name: '1 day earlier' }).click();
    await expect.poll(() => page.url()).toContain('1d');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await page.getByRole('radio', { name: 'Lines' }).click();
    await page.getByRole('button', { name: 'Fields', exact: true }).click();
    const sheet = page.getByRole('dialog', { name: 'Fields' });
    const only = sheet.getByRole('button', { name: 'Only status 504' });
    await expect(only).toBeVisible();
    expect(await violations(page)).toEqual([]);
    await only.click();
    await expect.poll(() => q(page)).toBe('{service_name="stub"} | json | status="504"');
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await open(page, '/t/demo/query/logql');
    await expect(rows(page).first()).toBeVisible();
    expect(
      await page.evaluate(() =>
        [...document.querySelectorAll('main *')]
          // The levels of the volume are one line that scrolls by itself.
          .filter((e) => e.closest('[data-levels]') === null)
          // What is said to a screen reader alone is a pixel wide, and its words go on behind it.
          .filter((e) => {
            let up: HTMLElement | null = e.parentElement;
            while (up !== null && up.offsetWidth > 1) up = up.parentElement;
            return up === null;
          })
          .filter((e) => e.getBoundingClientRect().right > innerWidth)
          .map((e) => e.outerHTML.slice(0, 200)),
      ),
    ).toEqual([]);
  });
});

// The stub always has lines, so this one asks the server.
test.describe('e2e:log-page no lines', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  test('without a query for everything: why, and places, whose name shows whole on focus', async ({
    page,
  }) => {
    await page.route(
      (u) => u.pathname === '/api/dash/v1/query/logql/begin',
      (route) =>
        route.fulfill({
          json: {
            text: null,
            label: null,
            without: [],
            covers: 'unknown',
            measured: { from: 0, to: 1 },
            pending: false,
            reason: 'refused',
            as_of: 1,
          },
        }),
    );
    await page.addInitScript(() => {
      localStorage.setItem('pulsus-dash.sidebar', 'collapsed');
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, '/t/demo/query/logql');
    const place = page.locator('[data-log-places] li button').first();
    const name = place.locator('span').first();
    await expect(place).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Too much for the source' })).toBeVisible();
    expect(await violations(page)).toEqual([]);
    const long = 'a-service-with-a-name-that-is-far-too-long-for-its-column';
    await name.evaluate((e, long) => {
      e.textContent = long;
    }, long);
    const fits = () => name.evaluate((e) => e.scrollWidth <= e.clientWidth);
    // The card's own height: the focus may scroll the page, and the name lies over what is below.
    const height = () => page.locator('[data-log-places]').evaluate((e) => e.clientHeight);
    const before = await height();
    expect(await fits()).toBe(false);
    await page.getByRole('combobox', { name: 'Search the logs' }).focus();
    await place.focus();
    // The ring and the whole name are for the keyboard.
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(place).toBeFocused();
    expect(await fits()).toBe(true);
    expect(await height()).toBe(before);
  });

  for (const [what, words] of [
    ['of many words', 'the payment of the order was refused by the bank '.repeat(4).trim()],
    ['without a space', 'x'.repeat(200)],
  ] as const)
    test(`on a phone a long filter ${what} fits, and the button to remove it has it whole in its name`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const place = '{app="checkout"}';
      await page.route(
        (u) => u.pathname === '/api/dash/v1/query/logql/range',
        async (route) => {
          const body = route.request().postDataJSON() as { query: string };
          if (body.query === place) return route.continue();
          // As the server says it of a query that fits no line.
          const r = await route.fetch({ postData: { ...body, query: place } });
          const json = (await r.json()) as object;
          return route.fulfill({ response: r, json: { ...json, streams: [] } });
        },
      );
      const q = encodeURIComponent(`${place} |= "${words}"`);
      await page.goto(
        `/t/demo/query/logql?from=2026-01-01T12:00:00.000Z&to=2026-01-01T13:00:00.000Z&refresh=off&q=${q}`,
      );
      await expect(page.getByText('No lines match')).toBeVisible();
      const remove = page
        .locator('[data-log-message]')
        .getByRole('button', { name: `Remove contains “${words}”`, exact: true });
      await expect(remove).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        390,
      );
      const message = await page.locator('[data-log-message]').evaluate((e) => {
        const r = e.getBoundingClientRect();
        return { left: r.left, right: r.right, over: e.scrollWidth - e.clientWidth };
      });
      expect(message.left).toBeGreaterThanOrEqual(0);
      expect(message.right).toBeLessThanOrEqual(390);
      expect(message.over).toBeLessThanOrEqual(0);
    });
});

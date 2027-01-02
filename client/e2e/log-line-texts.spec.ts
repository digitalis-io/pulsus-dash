/**
 * `e2e:log-line-texts` (SRF-081, T09-029): text in the lines on the log page, by pointer, by keys and on a phone, without a word of
 * LogQL typed; saved and opened again, and taken into an alert. Chromium only (`chromiumOnly`).
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { animationsDone, axeSerious, LOGS_RESULT, open, searchOf } from './helpers.ts';

const PLACE = '{service_name="stub"}';
const q = (page: Page) => searchOf(page)['q'];
const row = (page: Page, k: number) =>
  page.getByRole('group', { name: 'Text in the lines' }).getByRole('group').nth(k);
const chips = (page: Page) => page.locator('[data-text-chip]');
/** A press on a chip opens its row. */
const change = (page: Page, words: string) =>
  page.getByRole('button', { name: `Change “${words}”`, exact: true });
/** The empty row, which is there unless another is open in its place. */
const add = (page: Page) => page.locator('input[data-line-new]');
async function choose(page: Page, k: number, name: string): Promise<void> {
  await row(page, k)
    .getByRole('button', { name: /What to look for/ })
    .click();
  await page.getByRole('option', { name, exact: true }).click();
}
const wider = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test.describe('e2e:log-line-texts', () => {
  test('three texts by pointer: several texts, a network, a pattern that is wrong; Undo', async ({
    page,
  }) => {
    await open(page, LOGS_RESULT);
    await add(page).click();
    await page.keyboard.type('timeout');
    await row(page, 0).getByRole('button', { name: 'Or another one' }).click();
    await page.keyboard.type('refused');
    await page.keyboard.press('Enter');
    const texts = `${PLACE} |= "timeout" or "refused"`;
    await expect.poll(() => q(page)).toBe(texts);
    await add(page).click();
    await page.keyboard.type('10.0.0.0/8');
    await choose(page, 0, 'has no IP address');
    await expect.poll(() => q(page)).toBe(`${texts} != ip("10.0.0.0/8")`);
    await row(page, 0).getByRole('textbox').press('Enter');
    await expect(chips(page)).toHaveText([
      'contains any of timeout, refused',
      'has no IP address 10.0.0.0/8',
    ]);
    await expect(add(page)).toBeFocused();
    await choose(page, 0, 'matches the pattern');
    await row(page, 0).getByRole('textbox').fill('took (\\d+ms');
    await expect(row(page, 0)).toContainText('A bracket isn’t closed. Not run.');
    await page.keyboard.press('Enter');
    await page.getByRole('textbox', { name: 'LogQL query' }).focus();
    expect(q(page)).toBe(`${texts} != ip("10.0.0.0/8")`);
    await row(page, 0).getByRole('textbox').fill('took (\\d+)ms');
    await row(page, 0).getByRole('button', { name: 'Aa, capitals count' }).click();
    await expect.poll(() => q(page)).toBe(`${texts} != ip("10.0.0.0/8") |~ \`(?i)took (\\d+)ms\``);
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => q(page)).toBe(texts);
    await expect(chips(page)).toHaveText(['contains any of timeout, refused']);
    await change(page, 'contains any of timeout, refused').click();
    await expect(row(page, 0).getByRole('textbox')).toHaveCount(2);
    await expect(row(page, 1)).toHaveCount(0);
    await expect(row(page, 0).getByRole('textbox').first()).toBeFocused();
  });

  test('a chip that is pressed while something is typed: both are done', async ({ page }) => {
    await open(page, `${LOGS_RESULT}${encodeURIComponent(' |= "a" | json | status="500"')}`);
    await expect(chips(page)).toHaveText(['contains a']);
    await add(page).fill('a text that makes a wide chip');
    // Slowly, as a hand does: nothing may move under the pointer.
    await page
      .getByRole('button', { name: 'Turn “status is 500” into its opposite' })
      .click({ delay: 150 });
    await expect
      .poll(() => q(page))
      .toBe(`${PLACE} |= "a" |= "a text that makes a wide chip" | json | status!="500"`);
    await add(page).fill('b');
    await change(page, 'contains a').click({ delay: 150 });
    await expect(row(page, 0).getByRole('textbox')).toHaveValue('a');
    await change(page, 'contains a').click({ delay: 150 });
    await expect(add(page)).toHaveValue('');
    await expect(chips(page)).toHaveCount(3);
  });

  for (const width of [390, 1440])
    test(`by touch at ${String(width)} px: a tap on any chip counts while something is typed`, async ({
      browser,
    }) => {
      const context = await browser.newContext({
        hasTouch: true,
        viewport: { width, height: 900 },
      });
      const page = await context.newPage();
      await open(
        page,
        `${LOGS_RESULT}${encodeURIComponent(' |= "a" |= "b" | json | status="500"')}`,
      );
      await expect(chips(page)).toHaveCount(2);
      await add(page).tap();
      await add(page).fill('second');
      await page.getByRole('button', { name: 'Turn “status is 500” into its opposite' }).tap();
      await expect
        .poll(() => q(page))
        .toBe(`${PLACE} |= "a" |= "b" |= "second" | json | status!="500"`);
      await add(page).tap();
      await add(page).fill('third');
      await page.getByRole('button', { name: 'Remove “status is not 500”' }).tap();
      await expect.poll(() => q(page)).toBe(`${PLACE} |= "a" |= "b" |= "second" |= "third" | json`);
      await add(page).tap();
      await add(page).fill('fourth');
      await change(page, 'contains b').tap();
      await expect(row(page, 0).getByRole('textbox')).toHaveValue('b');
      await expect.poll(() => q(page)).toContain('|= "third" |= "fourth"');
      await context.close();
    });

  test('by keys alone: written, turned into its opposite, taken away; hints come at once', async ({
    page,
  }) => {
    await open(page, LOGS_RESULT);
    await add(page).focus();
    await page.keyboard.type('a');
    await page.keyboard.press('Enter');
    await expect.poll(() => q(page)).toBe(`${PLACE} |= "a"`);
    await expect(add(page)).toBeFocused();
    // The field, or, Aa; then the chip. Enter opens it, with the focus in its field.
    for (let k = 0; k < 3; k++) await page.keyboard.press('Tab');
    await expect(change(page, 'contains a')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(row(page, 0).getByRole('textbox')).toBeFocused();
    await expect(row(page, 0).getByRole('textbox')).toHaveValue('a');
    await page.keyboard.press('Escape');
    await expect(change(page, 'contains a')).toBeFocused();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect.poll(() => q(page)).toBe(`${PLACE} != "a"`);
    // The field, or, Aa.
    for (let k = 0; k < 3; k++) await page.keyboard.press('Tab');
    await expect(row(page, 0).getByRole('button', { name: 'Aa, capitals count' })).toBeFocused();
    await expect(page.getByRole('tooltip')).toContainText('Capitals count');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect.poll(() => q(page)).toBe(PLACE);
    await expect(add(page)).toBeFocused();
    await page.keyboard.type('b');
    await page.keyboard.press('Enter');
    await expect.poll(() => q(page)).toBe(`${PLACE} |= "b"`);
    await change(page, 'contains b').focus();
    await page.keyboard.press('Delete');
    await expect.poll(() => q(page)).toBe(PLACE);
    await expect(add(page)).toBeFocused();
  });

  test('at 1440 x 900 at least 20 lines are in sight, also with four texts', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, LOGS_RESULT);
    const inSight = () =>
      page.evaluate(() => {
        const list = document.querySelector('[data-log-scroller]')?.getBoundingClientRect();
        if (list === undefined) return 0;
        return [...document.querySelectorAll('[data-log-row]')].filter((r) => {
          const at = r.getBoundingClientRect();
          return at.top >= list.top - 1 && at.bottom <= Math.min(list.bottom, innerHeight) + 1;
        }).length;
      });
    const high = async () => (await page.locator('[data-query]').boundingBox())?.height ?? 0;
    await expect.poll(inSight).toBeGreaterThanOrEqual(20);
    const before = await high();
    for (const text of ['a', 'b', 'c']) {
      await add(page).fill(text);
      await page.keyboard.press('Enter');
    }
    await add(page).fill('line');
    await page.keyboard.press('Enter');
    await expect.poll(() => q(page)).toBe(`${PLACE} |= "a" |= "b" |= "c" |= "line"`);
    await expect(
      page
        .locator('[data-log-row] [data-lit]')
        .filter({ hasText: /^line$/ })
        .first(),
    ).toBeVisible();
    await expect(chips(page)).toHaveCount(4);
    expect(await high()).toBeCloseTo(before, 0);
    await expect.poll(inSight).toBeGreaterThanOrEqual(20);
    await expect(add(page)).toBeInViewport({ ratio: 0.9 });
    expect(
      await page.evaluate(() => document.documentElement.scrollHeight - innerHeight),
    ).toBeLessThanOrEqual(0);
  });

  for (const theme of ['dark', 'light'] as const)
    test(`${theme}: axe with every kind of chip and row, also on a phone, where nothing is wider than it`, async ({
      page,
    }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
        localStorage.setItem('pulsus-dash.sidebar', 'collapsed');
      }, theme);
      const texts = `|= "${'x'.repeat(120)}" or "b" !~ "(" != ip("10.0.0.1") |~ "(?i)a" or "b" |> "c"`;
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await open(page, `${LOGS_RESULT}${encodeURIComponent(` ${texts}`)}`);
        await expect(chips(page)).toHaveCount(5);
        // The one that is wrong stays open. A second one is opened, in place of the empty one.
        await expect(row(page, 1)).toBeVisible();
        await chips(page).first().getByRole('button').first().click();
        await expect(row(page, 0).getByRole('textbox')).toHaveCount(2);
        await animationsDone(page);
        // The editor scrolls a long query by the caret, which is in it.
        const faults = await axeSerious(page);
        expect(
          faults.filter((f) => !/^scrollable-region-focusable: [^,]*,\.cm-scroller$/.test(f)),
        ).toEqual([]);
        expect(await wider(page)).toBeLessThanOrEqual(0);
        const card = await page.locator('[data-query]').boundingBox();
        for (const field of await page.locator('[data-line] input').all()) {
          const at = await field.boundingBox();
          if (card === null || at === null) throw new Error('not drawn');
          expect(at.x + at.width).toBeLessThanOrEqual(card.x + card.width);
        }
      }
    });
});

test.describe('e2e:log-line-texts on the server', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  test('saved and opened again it has its chips, and an alert takes them', async ({
    page,
    request,
  }) => {
    const title = `Rows ${crypto.randomUUID().slice(0, 8)}`;
    const place = '/t/demo/query/logql?from=2026-01-01T00:00:00.000Z&to=2026-01-01T01:00:00.000Z';
    await page.goto(`${place}&refresh=off&q=${encodeURIComponent('{app="checkout"}')}`);
    await add(page).click();
    await page.keyboard.type('a');
    await page.keyboard.press('Enter');
    await change(page, 'contains a').click();
    await choose(page, 0, 'doesn’t contain');
    const text = '{app="checkout"} != "a"';
    await expect.poll(() => q(page)).toBe(text);
    await page.getByRole('button', { name: 'Save query…' }).click();
    await page.getByRole('dialog').getByRole('textbox', { name: 'Name' }).fill(title);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('group', { name: 'Saved query' })).toContainText(title);
    const saved = searchOf(page)['saved'] ?? '';
    try {
      await page.goto(place);
      await page.getByRole('button', { name: 'Saved queries' }).click();
      await page
        .getByRole('dialog')
        .locator('li')
        .filter({ hasText: title })
        .locator('[data-main]')
        .click();
      await expect.poll(() => q(page)).toBe(text);
      await expect(chips(page)).toHaveText(['doesn’t contain a']);
      await expect(add(page)).toHaveValue('');
      await page.getByRole('button', { name: 'Create alert' }).click();
      await expect(page).toHaveURL(/alerts\/rules\/new/);
      await expect(page.locator('.cm-content').first()).toContainText('!= "a"');
    } finally {
      const [uid = '', etag = ''] = saved.split('.');
      await request.delete(`${HTTP_BFF}/api/dash/v1/saved-queries/${uid}`, {
        headers: { 'If-Match': `"${etag}"` },
      });
    }
  });
});

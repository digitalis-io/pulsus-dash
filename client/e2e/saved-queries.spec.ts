/**
 * `e2e:saved-queries` (SRF-083, T09-022): on both query pages of the real server a query is saved, is there after a reload, is found
 * and opened with the same address, by pointer, by keys and on a phone; and between people, nobody loses what somebody else saved.
 * Chromium only (`chromiumOnly`).
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { animationsDone } from './helpers.ts';
import { ADA, BEN, NEEDS_SIGN_IN, NO_SIGN_IN, signIn, SIGN_IN_BFF, VIC } from './signIn.ts';

const API = '/api/dash/v1/saved-queries';
const WINDOW = 'from=2026-01-01T00%3A00%3A00.000Z&to=2026-01-01T01%3A00%3A00.000Z&refresh=off';
const PAGES = [
  {
    lang: 'promql',
    // Two queries, one hidden, with an earlier time, a limit and bars.
    asks: 'cmp=1d&hide=B&line=40&q=queries_select_rate&q=up&vis=bars',
    other: 'cmp=1d&hide=B&line=40&q=sum%28queries_select_rate%29&q=up&vis=bars',
    text: 'queries_select_rate',
  },
  {
    lang: 'logql',
    asks: 'dedupe=numbers&dir=forward&q=%7Bapp%3D%22checkout%22%7D',
    other: 'dedupe=numbers&dir=forward&q=%7Bapp%3D%22checkout%22%7D+%7C%3D+%60x%60',
    text: '{app="checkout"}',
  },
] as const;
type Lang = (typeof PAGES)[number]['lang'];

const url = (lang: Lang, asks = '') =>
  `/t/demo/query/${lang}?${WINDOW}${asks === '' ? '' : `&${asks}`}`;
/** What the address asks for, without the time and which saved query it is. */
const asksOf = (page: Page): string => {
  const p = new URL(page.url()).searchParams;
  for (const k of ['from', 'to', 'refresh', 'saved']) p.delete(k);
  return p.toString();
};
const savedOf = (page: Page) => new URL(page.url()).searchParams.get('saved');
const line = (page: Page) => page.getByRole('group', { name: 'Saved query' });
const list = (page: Page) => page.getByRole('dialog', { name: 'Saved queries' });
const form = (page: Page) => page.getByRole('dialog', { name: 'Save query' });
const row = (page: Page, title: string) =>
  list(page).locator('li').filter({ hasText: title }).locator('[data-main]');

async function openForm(page: Page, lang: Lang): Promise<void> {
  if (lang === 'promql') {
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Save query…' }).click();
  } else await page.getByRole('button', { name: 'Save query…' }).click();
  await expect(form(page).getByRole('textbox', { name: 'Name' })).toBeFocused();
}
async function openRow(page: Page, title: string): Promise<void> {
  await page.getByRole('button', { name: 'Saved queries' }).click();
  await row(page, title).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(line(page)).toContainText(title);
}
async function axe(page: Page): Promise<void> {
  await animationsDone(page);
  const r = await new AxeBuilder({ page })
    .include('[role="dialog"], [data-saved-line]')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(r.violations.map((v) => [v.id, v.nodes.map((n) => n.html)])).toEqual([]);
}
/** Deletes what a test has saved, as whoever asks. */
async function sweep(request: APIRequestContext, base: string, mark: string): Promise<void> {
  const r = await request.get(`${base}${API}`);
  if (!r.ok()) return;
  const { items } = (await r.json()) as { items: { uid: string; title: string; etag: string }[] };
  for (const q of items.filter((x) => x.title.includes(mark)))
    await request.delete(`${base}${API}/${q.uid}`, { headers: { 'If-Match': `"${q.etag}"` } });
}
const newMark = () => crypto.randomUUID().slice(0, 8);

test.describe('e2e:saved-queries', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });
  let mark = '';
  test.beforeEach(() => {
    mark = newMark();
  });
  test.afterEach(async ({ request }) => {
    await sweep(request, HTTP_BFF, mark);
  });

  for (const { lang, asks, other, text } of PAGES) {
    test(`${lang}: saved, there after a reload, found and opened with the same address`, async ({
      page,
    }) => {
      const title = `Kept ${mark}`;
      await page.goto(url(lang, asks));
      await openForm(page, lang);
      // Until people sign in, Personal isn't private, and says so.
      await expect(form(page)).toContainText('Not private yet.');
      await page.keyboard.type(title);
      await page.keyboard.press('Enter');
      await expect(line(page)).toHaveText(new RegExp(`^${title} · Personal`));
      expect(asksOf(page)).toBe(new URLSearchParams(asks).toString());
      const saved = savedOf(page);
      expect(saved).toMatch(/^[0-9a-f]{32}\.\d+$/);
      await page.reload();
      await expect(line(page)).toHaveText(new RegExp(`^${title} · Personal`));
      await expect(line(page)).not.toContainText('changed since');

      await page.goto(url(lang));
      await page.getByRole('button', { name: 'Saved queries' }).click();
      await list(page)
        .getByRole('searchbox')
        .fill(`${text.slice(0, 6)} ${mark}`);
      await expect(list(page).locator('li')).toHaveCount(1);
      await row(page, title).click();
      await expect(line(page)).toContainText(title);
      expect(asksOf(page)).toBe(new URLSearchParams(asks).toString());
      expect(savedOf(page)).toBe(saved);
      await page.goBack();
      await expect(line(page)).toHaveCount(0);
      expect(asksOf(page)).toBe('');
      await page.goForward();
      await expect(line(page)).toContainText(title);

      // Another query on it is a change, that one sees, saves and takes back.
      await page.goto(`${url(lang, other)}&saved=${saved ?? ''}`);
      await expect(line(page)).toContainText('changed since');
      await line(page).getByRole('button', { name: 'Save changes' }).click();
      await expect(line(page)).not.toContainText('changed since');
      await expect.poll(() => savedOf(page)).not.toBe(saved);
      // The address from before the change has its state: nothing is written over the newer one.
      await page.goto(`${url(lang, asks)}&saved=${saved ?? ''}`);
      await expect(line(page)).toContainText('changed since');
      await line(page).getByRole('button', { name: 'Save changes' }).click();
      await expect(line(page)).toContainText('Somebody changed it.');
      expect(savedOf(page)).toBe(saved);
    });

    test(`${lang}: by keys alone`, async ({ page }) => {
      const title = `Keys ${mark}`;
      await page.goto(url(lang, asks));
      const save =
        lang === 'promql'
          ? page.getByRole('button', { name: 'Save', exact: true })
          : page.getByRole('button', { name: 'Save query…' });
      await expect(save).toBeEnabled();
      await save.focus();
      await page.keyboard.press('Enter');
      if (lang === 'promql') {
        await expect(page.getByRole('menuitem', { name: 'Save query…' })).toBeFocused();
        await page.keyboard.press('Enter');
      }
      await expect(form(page).getByRole('textbox', { name: 'Name' })).toBeFocused();
      await page.keyboard.type(title);
      await page.keyboard.press('Tab');
      await page.keyboard.press('ArrowRight');
      await expect(form(page).getByRole('radio', { name: 'Everybody' })).toBeChecked();
      await page.keyboard.press('Enter');
      await expect(line(page)).toHaveText(new RegExp(`^${title} · Shared`));
      await expect(save).toBeFocused();

      await page.getByRole('button', { name: 'Saved queries' }).focus();
      await page.keyboard.press('Enter');
      await expect(list(page).getByRole('searchbox')).toBeFocused();
      await page.keyboard.type(mark);
      await expect(list(page).locator('li')).toHaveCount(1);
      await page.keyboard.press('ArrowDown');
      await expect(row(page, title)).toBeFocused();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Enter');
      await expect(page.getByRole('menuitem', { name: 'Rename…' })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(list(page).getByRole('textbox', { name: 'Name' })).toBeFocused();
      await page.keyboard.type(`Again ${mark}`);
      await page.keyboard.press('Enter');
      await expect(row(page, `Again ${mark}`)).toBeVisible();
      await expect(list(page).getByRole('button', { name: /^More for/ })).toBeFocused();
      await page.keyboard.press('Enter');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await expect(list(page)).toContainText('Everybody loses it.');
      await expect(list(page).getByRole('button', { name: 'Cancel' })).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Enter');
      await expect(list(page).locator('li')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('button', { name: 'Saved queries' })).toBeFocused();
      await expect(line(page)).toHaveCount(0);
      expect(savedOf(page)).toBeNull();
    });
  }

  for (const { lang, asks, other } of PAGES)
    test(`${lang}: Back with the dialog open, on a phone: the name goes to what was saved, not to the page`, async ({
      page,
      request,
    }) => {
      const [first, second] = [`First ${mark}`, `Second ${mark}`];
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(url(lang));
      const make = (title: string, asked: string) =>
        request.post(`${HTTP_BFF}${API}`, {
          data: {
            title,
            area: 'shared',
            spec: { lang, queries: [{ ref: 'A', text: new URLSearchParams(asked).get('q') }] },
          },
        });
      expect((await make(first, asks)).status()).toBe(201);
      expect((await make(second, other)).status()).toBe(201);
      await openRow(page, first);
      await openRow(page, second);
      await openForm(page, lang);
      await form(page).getByText('Save as a new one', { exact: true }).click();
      await page.goBack();
      await expect(line(page)).toContainText(first);
      const saved = savedOf(page);
      await form(page).getByRole('textbox', { name: 'Name' }).fill(`Third ${mark}`);
      await form(page).getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(line(page)).toContainText(first);
      expect(savedOf(page)).toBe(saved);
    });

  test('logql: the search box has room at every size, with a filter and Undo there', async ({
    page,
  }) => {
    for (const menu of ['expanded', 'collapsed']) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(url('logql'));
      await page.evaluate((m) => {
        localStorage.setItem('pulsus-dash.sidebar', m);
      }, menu);
      await page.goto(url('logql', PAGES[1].asks));
      const box = page.locator('[data-log-box]');
      await box.fill('timeout');
      await box.press('Enter');
      const undo = page.getByRole('button', { name: 'Undo', exact: true });
      await expect(undo).toBeVisible();
      for (const width of [360, 390, 699, 700, 720, 768, 850, 999, 1000, 1100, 1280, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await expect
          .poll(async () => (await box.boundingBox())?.width ?? 0, { message: `${menu} ${width}` })
          .toBeGreaterThanOrEqual(190);
        // Nothing is over the edge of the card, nor over the box.
        const card = await page.locator('[data-log-query]').boundingBox();
        const at = await box.boundingBox();
        const list = await page.getByRole('button', { name: 'Saved queries' }).boundingBox();
        if (card === null || at === null || list === null) throw new Error('not drawn');
        expect(list.x + list.width).toBeLessThanOrEqual(card.x + card.width);
        expect(list.x >= at.x + at.width || list.y >= at.y + at.height).toBe(true);
      }
    }
  });

  for (const { lang, asks, other } of PAGES)
    test(`${lang}: a long name, the state and a refusal can be read from 700 px up`, async ({
      page,
      request,
    }) => {
      const title = `${mark} ${'errors by service and region '.repeat(6)}`.trim();
      const r = await request.post(`${HTTP_BFF}${API}`, {
        data: {
          title,
          area: 'shared',
          spec: { lang, queries: [{ ref: 'A', text: new URLSearchParams(other).get('q') }] },
        },
      });
      const { uid } = (await r.json()) as { uid: string };
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${url(lang, asks)}&saved=${uid}.5`);
      const read = async (what: string): Promise<void> => {
        for (const width of [700, 768, 900, 1100, 1280, 1440]) {
          await page.setViewportSize({ width, height: 900 });
          const seen = await line(page).evaluate((el) => {
            const [name, state] = el.querySelectorAll('[data-saved-name] > *');
            const told = el.querySelector('[role="alert"]');
            const box = (e: Element) => e.getBoundingClientRect();
            const mine = box(el);
            const all = [name, state, told, ...el.querySelectorAll('button')].filter(
              (e): e is Element => e instanceof Element,
            );
            const hits = (a: DOMRect, b: DOMRect) =>
              a.left < b.right - 1 &&
              b.left < a.right - 1 &&
              a.top < b.bottom - 1 &&
              b.top < a.bottom - 1;
            return {
              name: name === undefined ? 0 : box(name).width,
              isCut: all.some((e) => box(e).right > mine.right + 1 || box(e).left < mine.left - 1),
              hits: all.some((x, i) => all.slice(i + 1).some((y) => hits(box(x), box(y)))),
            };
          });
          expect(seen.name, `${what} at ${width}`).toBeGreaterThanOrEqual(180);
          expect(seen, `${what} at ${width}`).toMatchObject({ isCut: false, hits: false });
        }
      };
      await expect(line(page)).toContainText('changed since');
      await read('changed');
      await line(page).getByRole('button', { name: 'Save changes' }).click();
      await expect(line(page)).toContainText('Somebody changed it.');
      await read('refused');
    });

  for (const theme of ['dark', 'light'] as const)
    test(`a11y ${theme}, and on a phone nothing is wider than it`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      for (const { lang, asks } of PAGES) {
        const title = `Room ${lang} ${mark}`;
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto(url(lang, asks));
        await openForm(page, lang);
        await axe(page);
        await page.keyboard.type(title);
        await page.keyboard.press('Enter');
        await expect(line(page)).toContainText(title);
        await axe(page);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.getByRole('button', { name: 'Saved queries' }).click();
        await expect(row(page, title)).toBeVisible();
        await axe(page);
        await list(page)
          .getByRole('button', { name: `More for “${title}”` })
          .click();
        await page.getByRole('menuitem', { name: 'Delete…' }).click();
        await expect(list(page)).toContainText('It can’t be brought back.');
        await axe(page);
        const over = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(over).toBeLessThanOrEqual(0);
        await page.keyboard.press('Escape');
      }
    });
});

test.describe('e2e:saved-queries between people', () => {
  test.skip(NO_SIGN_IN, NEEDS_SIGN_IN);
  test.use({ baseURL: SIGN_IN_BFF });

  test('one’s own is nobody else’s; a shared one is changed by Editors, and by nobody over another', async ({
    browser,
  }) => {
    const mark = newMark();
    const [{ lang, asks, other }] = PAGES;
    const pageOf = async (who: typeof ADA): Promise<Page> => {
      const page = await (await browser.newContext({ baseURL: SIGN_IN_BFF })).newPage();
      await signIn(page, who, url(lang, asks));
      return page;
    };
    const ben = await pageOf(BEN);
    await openForm(ben, lang);
    await expect(form(ben).getByRole('radio', { name: 'Only you' })).toBeChecked();
    await expect(form(ben)).not.toContainText('Not private yet.');
    await ben.keyboard.type(`Ben ${mark}`);
    await ben.keyboard.press('Enter');
    await expect(line(ben)).toContainText(`Ben ${mark} · Personal`);
    const link = ben.url();

    const ada = await pageOf(ADA);
    await ada.getByRole('button', { name: 'Saved queries' }).click();
    await list(ada).getByRole('searchbox').fill(mark);
    await expect(list(ada).locator('li')).toHaveCount(0);
    // The query of the link still works, and says nothing of whose it is.
    await ada.goto(link);
    await expect(ada.getByRole('button', { name: 'Saved queries' })).toBeVisible();
    await expect(ada.getByText(`Ben ${mark}`)).toHaveCount(0);

    await openForm(ben, lang);
    await form(ben).getByText('Everybody', { exact: true }).click();
    await expect(form(ben)).toContainText('Everybody will see it.');
    await form(ben).getByRole('button', { name: 'Save', exact: true }).click();
    await expect(line(ben)).toContainText(`Ben ${mark} · Shared`);

    const vic = await pageOf(VIC);
    await openRow(vic, `Ben ${mark}`);
    await vic.goto(vic.url().replace('q=queries_select_rate', 'q=sum%28queries_select_rate%29'));
    await expect(line(vic)).toContainText('changed since');
    await expect(line(vic).getByRole('button', { name: 'Save changes' })).toHaveCount(0);
    await line(vic).getByRole('button', { name: 'Save as a new one…' }).click();
    await expect(form(vic).getByRole('radio')).toHaveCount(0);
    await form(vic).getByRole('textbox', { name: 'Name' }).fill(`Vic ${mark}`);
    await form(vic).getByRole('button', { name: 'Save', exact: true }).click();
    await expect(line(vic)).toContainText(`Vic ${mark} · Personal`);

    // Ada has it open while Ben changes it.
    await ada.goto(url(lang));
    await openRow(ada, `Ben ${mark}`);
    await ben.goto(`${url(lang, other)}&saved=${savedOf(ben) ?? ''}`);
    await line(ben).getByRole('button', { name: 'Save changes' }).click();
    await expect(line(ben)).not.toContainText('changed since');
    await ada.getByRole('textbox', { name: 'PromQL query' }).click();
    await ada.keyboard.press('End');
    await ada.keyboard.type(' * 2');
    await line(ada).getByRole('button', { name: 'Save changes' }).click();
    await expect(line(ada)).toContainText('Somebody changed it.');
    const uid = savedOf(ben)?.split('.')[0] ?? '';
    const now = (await (await ben.request.get(`${API}/${uid}`)).json()) as {
      spec: { queries: { text: string }[] };
    };
    expect(now.spec.queries[0]?.text).toBe('sum(queries_select_rate)');

    for (const page of [ben, vic]) {
      await sweep(page.request, SIGN_IN_BFF, mark);
      await page.context().close();
    }
    await ada.context().close();
  });
});

/**
 * The frame of the query pages (SRF-093, T09 §4.12) with the metrics page in it: the columns folded to a strip and back, by
 * pointer, by keys and on a phone (`e2e:query-frame`); the switch between the three pages and the order of what can be done
 * (`e2e:query-switch`), with room at every width.
 */
import { expect, test, type Page } from '@playwright/test';
import { animationsDone, axeSerious, open, searchOf } from './helpers.ts';

const Q = 'sum by (route) (rate(http_requests_total{service="checkout"}[5m]))';
const TIME = 'from=now-1h&to=now&refresh=off';
const url = (path: string, q = '', more = '') =>
  `/t/demo/query/${path}?${TIME}${q === '' ? '' : `&q=${encodeURIComponent(q)}`}${more}`;
const card = (page: Page, kind: string) => page.locator(`[data-tray="${kind}"]`);
const strip = (page: Page) => page.getByRole('group', { name: 'The columns, folded' });
const chart = (page: Page) => page.locator('[data-chart-frame][data-frame-ready="true"]');
const height = async (page: Page) => (await chart(page).boundingBox())?.height ?? 0;

test.describe('e2e:query-frame', () => {
  test('folding gives the chart the window, and each part leads back to its column', async ({
    page,
  }) => {
    await open(page, url('promql', Q));
    await expect(chart(page)).toBeVisible();
    const before = await height(page);
    const widths = async (of: string) =>
      page
        .locator(of)
        .evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().width)));
    const columns = await widths('[data-tray]');
    await page.getByRole('button', { name: 'Fold the columns' }).click();
    await expect(strip(page)).toBeVisible();
    await expect(card(page, 'metric')).toBeHidden();
    await expect.poll(() => height(page)).toBeGreaterThan(before + 200);
    // Each part stands where its column did.
    expect(await widths('[data-strip] button')).toEqual(columns);
    await expect(strip(page).getByRole('button')).toHaveText([
      'Metrics http_requests_total',
      'Labels by route',
      'Values service is checkout',
      'Functions rate, sum',
    ]);
    await page.reload();
    await expect(strip(page)).toBeVisible();
    await strip(page)
      .getByRole('button', { name: /^Values/ })
      .click();
    await expect(strip(page)).toBeHidden();
    await expect(card(page, 'value').locator(':focus')).toHaveCount(1);
    await expect.poll(() => height(page)).toBeLessThan(before + 2);
  });

  test('the lists are where they were left, and nothing takes the focus from nowhere', async ({
    page,
  }) => {
    await open(page, url('promql', Q));
    const list = card(page, 'metric').locator('[role="grid"]').locator('xpath=..');
    const top = () =>
      card(page, 'metric').evaluate((c) =>
        Math.max(0, ...[...c.querySelectorAll('*')].map((e) => e.scrollTop)),
      );
    await list.hover();
    await page.mouse.wheel(0, 300);
    await expect.poll(top).toBeGreaterThan(100);
    const was = await top();
    await page.getByRole('button', { name: 'Fold the columns' }).click();
    await expect(strip(page)).toBeVisible();
    // Another query, by the keys: its first step is a metric.
    await page.keyboard.press('\\');
    await expect(strip(page)).toBeHidden();
    expect(await top()).toBe(was);
  });

  test('by keys: the focus stays with the column, and a letter in a field is a letter', async ({
    page,
  }) => {
    await open(page, url('promql', Q));
    const label = card(page, 'label').locator('[data-key="route"] [data-main]');
    await label.waitFor();
    await page.keyboard.press('/');
    await page.keyboard.type('\\g');
    await expect(page.locator('[data-query-search]')).toHaveValue('\\g');
    await page.keyboard.press('Escape');
    await expect(strip(page)).toBeHidden();
    await label.focus();
    await page.keyboard.press('\\');
    await expect(strip(page).getByRole('button', { name: /^Labels/ })).toBeFocused();
    await page.keyboard.press('\\');
    await expect(label).toBeFocused();
    await page.keyboard.press('\\');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(card(page, 'value').locator(':focus')).toHaveCount(1);
    expect(searchOf(page)['q']).toBe(Q);
  });

  test('a phone: four tabs that say what is chosen; a board’s filters stay in sight', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, url('promql', Q, '&f=env%3Dprod'));
    const tabs = page.getByRole('radiogroup', { name: 'What to choose' });
    await expect(tabs.getByRole('radio')).toHaveText([
      'Metrics http_requests_total',
      'Labels by route',
      'Values service is checkout',
      'Functions rate, sum',
    ]);
    await expect(page.getByRole('list', { name: 'Label filters' })).toBeVisible();
    await tabs.getByRole('radio', { name: 'Labels' }).click();
    await expect(card(page, 'label')).toBeVisible();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Space');
    await expect(card(page, 'value')).toBeVisible();
    for (const name of ['Undo', 'Clear', 'Saved queries', 'Save'])
      await expect(page.getByRole('button', { name, exact: true })).toBeInViewport();
    await expect(page.getByRole('button', { name: 'Fold the columns' })).toBeHidden();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
  });

  for (const theme of ['dark', 'light'] as const)
    test(`folded, ${theme}: nothing that axe finds`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
        localStorage.setItem('pulsus-dash.queryFolded', '1');
      }, theme);
      await open(page, url('promql', Q));
      await expect(strip(page)).toBeVisible();
      await expect(chart(page)).toBeVisible();
      await animationsDone(page);
      expect(await axeSerious(page)).toEqual([]);
    });
});

const PAGES = [
  { path: 'promql', word: 'Metrics', q: Q },
  { path: 'logql', word: 'Logs', q: '{service_name="stub"}' },
  { path: 'traceql', word: 'Traces', q: '' },
] as const;
const pages = (page: Page) =>
  page.getByRole('banner').getByRole('navigation', { name: 'What to query' });

test.describe('e2e:query-switch', () => {
  test('from page to page: the switch stands still, and the time goes along', async ({ page }) => {
    await open(page, url('promql', Q).replace('now-1h', 'now-6h'));
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const place = () => pages(page).boundingBox();
    const first = await place();
    for (const p of [PAGES[1], PAGES[2], PAGES[0]]) {
      await pages(page)
        .getByRole('link', { name: new RegExp(`^${p.word}`) })
        .click();
      await expect(page).toHaveURL((u) => u.pathname.endsWith(p.path));
      await expect(
        pages(page).getByRole('link', { name: new RegExp(`^${p.word}`) }),
      ).toHaveAttribute('aria-current', 'true');
      expect(await place()).toEqual(first);
      // The logs have a query of their own to begin with.
      expect(searchOf(page)).toMatchObject({ from: 'now-6h', to: 'now', refresh: 'off' });
      await expect(page.getByRole('button', { name: 'Clear' })).toBeVisible();
    }
  });

  for (const p of PAGES)
    test(`${p.path}: the actions stand in one order and fit at every width`, async ({ page }) => {
      await open(page, url(p.path, p.q));
      await expect(page.getByRole('button', { name: 'Clear' })).toBeVisible();
      const main = page.getByRole('main');
      for (const menu of ['expanded', 'collapsed'])
        for (const width of [360, 390, 480, 600, 700, 768, 900, 1000, 1100, 1280, 1440, 1920]) {
          if (width === 360 && menu === 'collapsed') {
            await page.setViewportSize({ width: 1440, height: 900 });
            await page.getByRole('button', { name: 'Collapse sidebar' }).click();
          }
          await page.setViewportSize({ width, height: 900 });
          const at = `${menu} ${String(width)}`;
          // The menu beside it has the same three, and the header no room for more than the time.
          if (menu === 'expanded' && width >= 480 && width < 620) continue;
          // All three pages can be pressed, as soon as the header has taken its form for this width.
          const links = () =>
            pages(page)
              .getByRole('link')
              .evaluateAll((els) =>
                els.map((e) => {
                  const b = e.getBoundingClientRect();
                  const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
                  return b.width >= 24 && b.height >= 24 && e.contains(top);
                }),
              );
          await expect.poll(links, { message: at }).toEqual([true, true, true]);
          // None of them is over anything else in the header.
          const boxes = await page.getByRole('banner').evaluate((h) =>
            [...h.querySelectorAll('a, button, h1 ~ nav')]
              .filter((e) => e.tagName !== 'NAV' && e.getClientRects().length > 0)
              .map((e) => {
                const b = e.getBoundingClientRect();
                return { x: b.x, y: b.y, r: b.right, b: b.bottom, t: e.textContent };
              }),
          );
          for (const [i, a] of boxes.entries())
            for (const c of boxes.slice(i + 1))
              expect(
                a.x < c.r - 0.5 && c.x < a.r - 0.5 && a.y < c.b - 0.5 && c.y < a.b - 0.5,
                `${at}: ${a.t} and ${c.t}`,
              ).toBe(false);
          const xs: number[] = [];
          for (const name of ['Undo', 'Clear', 'Saved queries', /^Save\b/]) {
            const [b] = await main.getByRole('button', { name, exact: true }).all();
            const box = await b?.boundingBox();
            if (box != null) xs.push(box.x);
          }
          expect(xs, at).toEqual(xs.toSorted((a, b) => a - b));
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
            at,
          ).toBeLessThanOrEqual(0);
        }
    });
});

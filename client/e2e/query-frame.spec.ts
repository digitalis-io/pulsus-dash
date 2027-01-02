/**
 * The skeleton of the query pages (SRF-093, T09 §4.12) on the metrics page: lists that fold, by pointer and by keys, and that are
 * a sheet on a phone (`e2e:query-frame`); the switch between the three pages and the order of what can be done
 * (`e2e:query-switch`), with room at every width.
 */
import { expect, test, type Page } from '@playwright/test';
import { animationsDone, axeSerious, open, searchOf } from './helpers.ts';

const Q = 'sum by (route) (rate(http_requests_total{service="checkout"}[5m]))';
const TIME = 'from=now-1h&to=now&refresh=off';
const url = (path: string, q = '', more = '') =>
  `/t/demo/query/${path}?${TIME}${q === '' ? '' : `&q=${encodeURIComponent(q)}`}${more}`;
const list = (page: Page, kind: string) => page.locator(`[data-tray="${kind}"]`);
const arrow = (page: Page, kind: string) =>
  list(page, kind).locator('button[aria-expanded]').first();
const chart = (page: Page) => page.locator('[data-chart-frame][data-frame-ready="true"]');
const KINDS = ['metric', 'label', 'value'];

test.describe('e2e:query-frame', () => {
  test('a list folds to its head and gives its room to the others; it is so after a reload', async ({
    page,
  }) => {
    await open(page, url('promql', Q));
    await expect(chart(page)).toBeVisible();
    const high = async (kind: string) => (await list(page, kind).boundingBox())?.height ?? 0;
    const before = await high('value');
    await arrow(page, 'label').click();
    await expect(arrow(page, 'label')).toHaveAttribute('aria-expanded', 'false');
    expect(await high('label')).toBeLessThan(50);
    expect(await high('value')).toBeGreaterThan(before + 20);
    await page.reload();
    await expect(arrow(page, 'label')).toHaveAttribute('aria-expanded', 'false');
    await arrow(page, 'label').click();
    await expect.poll(() => high('value')).toBeLessThan(before + 2);
  });

  test('by keys: all lists fold, the focus goes to the arrow, and a letter in a field is a letter', async ({
    page,
  }) => {
    await open(page, url('promql', Q));
    const label = list(page, 'label').locator('[data-key="route"] [data-main]');
    await label.waitFor();
    await page.keyboard.press('/');
    await page.keyboard.type('\\g');
    await expect(page.locator('[data-query-search]')).toHaveValue('\\g');
    await page.keyboard.press('Escape');
    for (const kind of KINDS)
      await expect(arrow(page, kind)).toHaveAttribute('aria-expanded', 'true');
    await label.focus();
    await page.keyboard.press('\\');
    for (const kind of KINDS)
      await expect(arrow(page, kind)).toHaveAttribute('aria-expanded', 'false');
    await expect(arrow(page, 'label')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(label).toBeVisible();
    expect(searchOf(page)['q']).toBe(Q);
  });

  test('a phone: the lists are a sheet; a board’s filters and the actions stay in sight', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, url('promql', Q, '&f=env%3Dprod'));
    await expect(page.getByRole('list', { name: 'Label filters' })).toBeVisible();
    for (const name of ['Undo', 'Clear', 'Saved queries', 'Save query…', 'Share', 'Run'])
      await expect(page.getByRole('button', { name, exact: true })).toBeInViewport();
    await page.locator('[data-fields-button]').click();
    const sheet = page.getByRole('dialog');
    for (const kind of KINDS) await expect(sheet.locator(`[data-tray="${kind}"]`)).toBeVisible();
    await animationsDone(page);
    expect(await axeSerious(page)).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
  });

  test('the lists: dragged, by keys and for whole names, the same on the three pages and after a reload', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, url('promql', Q));
    const edge = page.getByRole('separator', { name: 'Width of the lists' });
    const lists = page.locator('aside').filter({ has: edge });
    const whole = lists.getByRole('button', { name: 'Show whole names' });
    const wide = async () => Math.round((await lists.boundingBox())?.width ?? 0);
    await expect.poll(wide).toBe(336);
    const at = await edge.boundingBox();
    if (at === null) throw new Error('no edge');
    // Taken at its far end: the lists go by the distance, and stay there when it is let go.
    const x = at.x + at.width - 2;
    await page.mouse.move(x, 600);
    await page.mouse.down();
    await page.mouse.move(x - 120, 600, { steps: 5 });
    await expect.poll(wide).toBe(216);
    await page.mouse.up();
    await expect.poll(wide).toBe(216);
    await page.reload();
    await expect.poll(wide).toBe(216);
    for (const path of ['logql', 'traceql']) {
      await open(page, url(path));
      await expect.poll(wide).toBe(216);
      await expect(whole).toHaveCount(1);
    }
    await open(page, url('promql', Q));
    const cut = () =>
      lists
        .locator('[data-key] span')
        .evaluateAll(
          (all) =>
            all.filter(
              (e) =>
                getComputedStyle(e).textOverflow === 'ellipsis' && e.scrollWidth > e.clientWidth,
            ).length,
        );
    await expect.poll(cut).toBeGreaterThan(0);
    await whole.click();
    await expect(whole).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(cut).toBe(0);
    await edge.dblclick();
    await expect.poll(wide).toBe(216);
    await edge.focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Shift+ArrowRight');
    await expect.poll(wide).toBe(256);
    await page.keyboard.press('Home');
    await expect.poll(wide).toBe(180);
    await page.keyboard.press('End');
    // The results keep half of it. The keys go on from there, not from a width that doesn't show.
    const half = async () =>
      Math.floor(((await page.locator('[data-query]').boundingBox())?.width ?? 0) / 2);
    const widest = await half();
    expect(widest).toBeLessThan(640);
    await expect.poll(wide).toBe(widest);
    await page.keyboard.press('ArrowLeft');
    await expect.poll(wide).toBe(widest - 8);
    // Where the lists are a sheet there is no edge.
    await page.setViewportSize({ width: 1100, height: 900 });
    await expect.poll(async () => Math.abs((await wide()) - (await half()))).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 900, height: 900 });
    await expect(edge).toHaveCount(0);
    await page.locator('[data-fields-button]').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(
      page.getByRole('dialog').getByRole('button', { name: 'Show whole names' }),
    ).toHaveCount(0);
  });

  for (const [path, name] of [
    ['promql', '[data-key] [data-main] span'],
    ['logql', '[data-field] span'],
    ['traceql', '[data-row] > b'],
  ] as const)
    test(`${path}: a long name is whole after a press on the button for whole names`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await open(page, url(path));
      const lists = page
        .locator('aside')
        .filter({ has: page.getByRole('separator', { name: 'Width of the lists' }) });
      await lists.locator(name).first().waitFor();
      // The first that can be cut gets more letters than fit.
      const long = await lists.locator(name).evaluateAll((all) => {
        const one = all.find((e) => getComputedStyle(e).textOverflow === 'ellipsis');
        if (one === undefined) return false;
        one.textContent = 'a-long-name-'.repeat(5);
        one.setAttribute('data-long', '');
        return one.scrollWidth > one.clientWidth;
      });
      expect(long).toBe(true);
      await lists.getByRole('button', { name: 'Show whole names' }).click();
      await expect
        .poll(() =>
          lists.locator('[data-long]').evaluate((e) => Math.max(0, e.scrollWidth - e.clientWidth)),
        )
        .toBe(0);
    });

  test('traces: the title of the list gives way to the buttons in its head, and is whole on pointing at it', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, url('traceql'));
    const edge = page.getByRole('separator', { name: 'Width of the lists' });
    const head = page.locator('aside').filter({ has: edge }).locator('section').first();
    const title = head.locator('[data-by] > b');
    await expect(title).toHaveText('service.name');
    const cut = () => title.evaluate((e) => e.scrollWidth - e.clientWidth);
    /** Which buttons of the head can't be pressed in their middle. */
    const lost = () =>
      head.evaluate((h) =>
        [...(h.querySelector('h2')?.parentElement?.querySelectorAll('button') ?? [])]
          .filter((b) => {
            const r = b.getBoundingClientRect();
            return !b.contains(
              document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2),
            );
          })
          .map((b) => b.getAttribute('aria-label')),
      );
    expect(await lost()).toEqual([]);
    expect(await cut()).toBe(0);
    await edge.focus();
    await page.keyboard.press('Home');
    await expect(edge).toHaveAttribute('aria-valuenow', '180');
    expect(await lost()).toEqual([]);
    await page.evaluate(() => {
      localStorage.removeItem('pulsus-dash.queryWidth');
    });
    await page.reload();
    await expect(edge).toHaveAttribute('aria-valuenow', '336');
    await expect(title).toHaveText('service.name');
    await title.evaluate((e) => {
      e.textContent = 'a.long.name.'.repeat(5);
    });
    expect(await cut()).toBeGreaterThan(0);
    expect(await lost()).toEqual([]);
    await expect(title).toHaveAttribute('title', 'service.name');
  });

  test('what the log page suggests lies over the edge of the lists; the menu’s edge lights up alone', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, url('logql', '{service_name="stub"}'));
    const edge = page.getByRole('separator', { name: 'Width of the lists' });
    await page.getByRole('combobox', { name: 'Search the logs' }).click();
    const options = page.getByRole('listbox', { name: 'Suggestions' }).getByRole('option');
    await expect(options.nth(5)).toBeVisible();
    const under = await edge.evaluate((e) => {
      const at = e.getBoundingClientRect();
      const x = at.left + at.width / 2;
      const over = [...document.querySelectorAll('[role="option"]')].filter((o) => {
        const r = o.getBoundingClientRect();
        return r.right > x && r.bottom > at.top;
      });
      return over.map((o) => {
        const r = o.getBoundingClientRect();
        return o.contains(document.elementFromPoint(x, r.top + r.height / 2));
      });
    });
    expect(under.length).toBeGreaterThan(0);
    expect(under).not.toContain(false);
    await page.keyboard.press('Escape');

    const menu = await page.getByRole('separator', { name: 'Sidebar width' }).boundingBox();
    if (menu === null) throw new Error('no edge');
    const light = () => edge.evaluate((e) => getComputedStyle(e, '::after').opacity);
    await page.mouse.move(menu.x + 2, 600);
    await page.mouse.down();
    await page.mouse.move(menu.x + 42, 600, { steps: 4 });
    await expect(page.locator('[data-resizing]')).toHaveCount(1);
    await animationsDone(page);
    expect(await light()).toBe('0');
    await page.mouse.up();
  });

  for (const theme of ['dark', 'light'] as const)
    test(`folded and open, ${theme}: nothing that axe finds`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await open(page, url('promql', Q));
      await expect(chart(page)).toBeVisible();
      await animationsDone(page);
      expect(await axeSerious(page)).toEqual([]);
      await page.keyboard.press('\\');
      await expect(arrow(page, 'metric')).toHaveAttribute('aria-expanded', 'false');
      await animationsDone(page);
      expect(await axeSerious(page)).toEqual([]);
    });
});

const PAGES = [
  { path: 'promql', word: 'Metrics', q: Q },
  { path: 'logql', word: 'Logs', q: '{service_name="stub"}' },
  { path: 'traceql', word: 'Traces', q: '' },
] as const;
const ACTIONS = ['Undo', 'Clear', 'Saved queries', 'Save query…', 'Create alert', 'Share', 'Run'];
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
          // In the order that one reads them, on one line or on several.
          const places: number[] = [];
          for (const name of ACTIONS) {
            const [b] = await main.getByRole('button', { name, exact: true }).all();
            const box = await b?.boundingBox();
            if (box != null) places.push(Math.round(box.y) * 10_000 + box.x);
          }
          expect(places.length, at).toBe(p.path === 'traceql' ? 6 : 7);
          expect(places, at).toEqual(places.toSorted((a, b) => a - b));
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
            at,
          ).toBeLessThanOrEqual(0);
        }
    });
});

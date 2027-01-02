/**
 * The PromQL page over the stub's two sources, which have no label in common (T09 §4.9, SRF-082): metrics, labels, values
 * and functions in any order give one query (`e2e:prom-page`), by keys alone (`e2e:prom-page-keyboard`), and on a phone
 * (`e2e:prom-page-phone`).
 */
import { expect, test, type Page } from '@playwright/test';
import { open, searchOf } from './helpers.ts';
import { addFunction, card, field } from './promLists.ts';

const PAGE = (tenant: string, q = '') =>
  `/t/${tenant}/query/promql?from=now-1h&to=now&refresh=off${q === '' ? '' : `&q=${encodeURIComponent(q)}`}`;

const query = (page: Page) => expect.poll(() => searchOf(page)['q'] ?? '');
const ready = (page: Page) => page.locator('[data-chart-frame][data-frame-ready="true"]');

const SOURCES = [
  {
    tenant: 'demo',
    metric: /^http_requests_in_flight, /,
    label: 'service',
    value: 'checkout',
    by: 'namespace',
    text: 'max by (namespace) (http_requests_in_flight{service="checkout"})',
  },
  {
    tenant: 'sandbox',
    metric: /^paint_level_ratio, /,
    label: 'hall',
    value: 'north',
    by: 'alloy',
    text: 'max by (alloy) (paint_level_ratio{hall="north"})',
  },
] as const;

test.describe('e2e:prom-page', () => {
  for (const s of SOURCES) {
    for (const order of ['mvgf', 'vmfg', 'gfvm', 'fgmv'] as const) {
      test(`${s.tenant}: ${order} gives the one query, and Back takes one press back`, async ({
        page,
      }) => {
        await open(page, PAGE(s.tenant));
        const steps = {
          m: () => card(page, 'metric').getByRole('button', { name: s.metric }).first().click(),
          v: async () => {
            const name = new RegExp(`^${s.label}\\b`);
            await card(page, 'label').getByRole('button', { name }).first().click();
            const value = new RegExp(`^${s.label} ${s.value}\\b`);
            await card(page, 'value').getByRole('button', { name: value }).first().click();
          },
          g: async () => {
            const row = card(page, 'label').locator(`[data-key="${s.by}"]`);
            await row.hover();
            await row.getByRole('button', { name: `Group by ${s.by}` }).click();
          },
          f: () => addFunction(page, /^max, /),
        };
        let before = '';
        for (const [i, step] of Array.from(order).entries()) {
          before = searchOf(page)['q'] ?? '';
          await steps[step as keyof typeof steps]();
          await query(page).not.toBe(before);
          if (i === 3) await query(page).toBe(s.text);
        }
        await expect(ready(page)).toBeVisible();
        await expect(page.getByRole('table').getByRole('row')).toHaveCount(4);
        await expect(page.getByRole('textbox', { name: 'PromQL query' })).toHaveText(s.text);
        await page.goBack();
        await query(page).toBe(before);
      });
    }
  }

  test('all labels of the series are text to copy, and Ctrl+C takes the tooltip from a field', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await open(page, PAGE('demo', 'sum by (route) (rate(http_requests_total[5m]))'));
    await expect(ready(page)).toBeVisible();
    await page.getByRole('button', { name: 'All labels' }).click();
    const dialog = page.getByRole('dialog', { name: '3 series' });
    await expect(dialog.getByRole('columnheader')).toHaveText([
      'Now',
      'Average',
      'Highest',
      'series',
    ]);
    await dialog.getByRole('button', { name: 'Copy series' }).click();
    await expect(dialog.getByRole('status')).toHaveText('Copied');
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied.split('\n').sort()).toEqual([
      'stub_metric{series="0"}',
      'stub_metric{series="1"}',
      'stub_metric{series="2"}',
    ]);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await (await field(page, 'metric')).focus();
    await ready(page).hover();
    await expect(page.locator('[data-copy-hint]')).toHaveText('Ctrl+C to copy values');
    await page.keyboard.press('Control+c');
    await expect(page.getByRole('dialog', { name: 'Values as text' })).toBeVisible();
  });

  test('the tooltip is about the one line under the pointer, beside it, and not there away from the lines', async ({
    page,
  }) => {
    await open(page, PAGE('demo', 'stub_wide'));
    const frame = ready(page);
    await expect(frame).toBeVisible();
    const box = await frame.boundingBox();
    if (box === null) throw new Error('no chart');
    const x = box.x + box.width / 2;
    const card = frame.locator('[data-detail]');
    await page.mouse.move(x, box.y + box.height / 4);
    await expect(card).toHaveCount(1);
    await expect(card.locator('[data-row]')).toHaveCount(1);
    await expect(card.locator('[data-label-row="own"]')).toHaveText([/^podpod-\d+$/]);
    // The line that the card is about stands out, and its row in the table is lit.
    const pod = (await card.locator('[data-label-row="own"] span').last().textContent()) ?? '';
    await expect(frame).toHaveAttribute('data-emphasis', /^[0-9a-f]{16}$/);
    await expect(page.locator('tr[data-hovered]')).toContainText(pod);
    await expect
      .poll(async () => {
        const at = await page.locator('[data-chart-tooltip]').first().boundingBox();
        return at === null ? Infinity : at.x - x;
      })
      .toBeLessThan(40);
    // The lines are between 400 and 600 of 700.
    await page.mouse.move(x, box.y + box.height * 0.75);
    await expect(card).toHaveCount(0);
    await expect(frame.locator('[data-hover-time]')).toBeVisible();
  });

  for (const [width, height] of [
    [1280, 600],
    [640, 360],
    [360, 640],
  ] as const)
    test(`the tooltip of many long labels is in the window and off the pointer and the point, ${String(width)} × ${String(height)}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      await open(page, PAGE('demo', 'stub_labels'));
      const frame = ready(page);
      await expect(frame).toBeVisible();
      await frame.evaluate((el) => {
        el.scrollIntoView({ block: 'center' });
      });
      const box = await frame.boundingBox();
      const [px = 0, py = 0, pw = 0, ph = 0] =
        (await frame.getAttribute('data-plot'))?.split(',').map(Number) ?? [];
      if (box === null) throw new Error('no chart');
      const tip = page.locator('[data-chart-tooltip]').first();
      let seen = 0;
      for (const fx of [0.05, 0.3, 0.5, 0.7, 0.95])
        for (const fy of [0.1, 0.3, 0.5, 0.7, 0.9]) {
          const [x, y] = [box.x + px + fx * pw, box.y + py + fy * ph];
          if (y < 1 || y > height - 1) continue;
          await page.mouse.move(x, y);
          // Two frames for the answer, and the card at rest.
          await page.waitForTimeout(150);
          if (!(await tip.isVisible())) continue;
          const at = await tip.boundingBox();
          if (at === null) continue;
          seen++;
          const where = `${String(fx)}, ${String(fy)}: ${JSON.stringify(at)}`;
          expect(at.x, where).toBeGreaterThanOrEqual(0);
          expect(at.y, where).toBeGreaterThanOrEqual(0);
          expect(at.x + at.width, where).toBeLessThanOrEqual(width);
          expect(at.y + at.height, where).toBeLessThanOrEqual(height);
          const isOver = x >= at.x && x <= at.x + at.width && y >= at.y && y <= at.y + at.height;
          expect(isOver, `over the pointer at ${where}`).toBe(false);
          await expect(tip.locator('[data-labels-more]')).toHaveText(/^and \d+ more$/);
          await expect(frame).toHaveAttribute('data-emphasis', /^[0-9a-f]{16}$/);
        }
      expect(seen).toBeGreaterThan(4);
    });

  for (const [width, height] of [
    [1440, 900],
    [360, 640],
  ] as const)
    test(`pods that differ in their last letter only are told apart in the tooltip, ${String(width)} × ${String(height)}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      await open(page, PAGE('demo', 'stub_labels'));
      const frame = ready(page);
      await expect(frame).toBeVisible();
      await frame.evaluate((el) => {
        el.scrollIntoView({ block: 'center' });
      });
      const box = await frame.boundingBox();
      if (box === null) throw new Error('no chart');
      const pod = page.locator('[data-chart-tooltip] [data-label-row="own"]:not([hidden])').first();
      /** The value where all rows that it needs are drawn, as a copy of it has them; else that it was cut. */
      const visible = () =>
        pod
          .locator('span')
          .last()
          .evaluate((cell) => {
            const { width, height } = cell.getBoundingClientRect();
            const copy = document.createElement('div');
            copy.textContent = cell.textContent;
            copy.style.cssText = `position: absolute; overflow-wrap: anywhere; width: ${String(width)}px`;
            copy.style.font = getComputedStyle(cell).font;
            cell.parentElement?.append(copy);
            const needs = copy.getBoundingClientRect().height;
            copy.remove();
            return Math.abs(height - needs) < 1 ? cell.textContent : 'cut';
          });
      const whole = new Set<string>();
      const seen = new Set<string>();
      for (let fy = 0.05; fy < 0.95; fy += 0.05) {
        await page.mouse.move(box.x + box.width / 2, box.y + box.height * fy);
        await page.waitForTimeout(100);
        if (!(await pod.isVisible())) continue;
        whole.add((await pod.locator('span').last().textContent()) ?? '');
        seen.add(await visible());
      }
      expect(whole.size).toBeGreaterThan(1);
      expect([...seen].sort()).toEqual([...whole].sort());
      for (const text of seen) expect(text).toMatch(/^payments-[^…]*-x2k9\d$/);
    });

  for (const width of [1440, 600, 360, 320])
    test(`a long pod keeps its end in its row of the table, on one line, ${String(width)} px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await open(page, PAGE('demo', 'stub_labels'));
      await expect(ready(page)).toBeVisible();
      const rows = page.locator('tbody tr:has([data-name-end])');
      await expect(rows).toHaveCount(3);
      await rows.first().scrollIntoViewIfNeeded();
      await expect(rows.first()).toHaveAttribute(
        'title',
        /^stub_labels\{.*pod="payments-.*-x2k9\d"/,
      );
      await expect(rows.first().locator('td')).toHaveCount(width < 700 ? 2 : 4);
      const names = page.locator(width < 700 ? '[data-name-brief]' : '[data-name-end]');
      const seen = new Set<string>();
      for (const name of await names.all()) {
        await expect(name).toHaveText(/-x2k9\d$/);
        seen.add((await name.textContent()) ?? '');
        const cell = name.locator('xpath=ancestor::td');
        const [e, c] = await Promise.all([name.boundingBox(), cell.boundingBox()]);
        if (e === null || c === null) throw new Error('not drawn');
        expect(e.width).toBeGreaterThan(30);
        expect(e.x).toBeGreaterThanOrEqual(c.x);
        expect(e.x + e.width).toBeLessThanOrEqual(c.x + c.width + 1);
        // Nothing of it is cut.
        expect(await name.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
        expect(c.height).toBeLessThan(40);
      }
      expect(seen.size).toBe(3);
    });

  test('Group by stands in its row: 6 px from its end, 20 px high, flat and in the middle', async ({
    page,
  }) => {
    await open(page, PAGE('demo', 'http_requests_total'));
    const row = card(page, 'label').locator('[data-key="route"]');
    await row.hover();
    const button = row.getByRole('button', { name: 'Group by route' });
    const [r, b] = await Promise.all([row.boundingBox(), button.boundingBox()]);
    if (r === null || b === null) throw new Error('not drawn');
    const face = await button.evaluate((el) => {
      const s = getComputedStyle(el, '::before');
      return {
        top: s.top,
        height: s.height,
        right: s.right,
        shadow: s.boxShadow,
        image: s.backgroundImage,
      };
    });
    expect(face).toEqual({
      top: '2px',
      height: '20px',
      right: '0px',
      shadow: 'none',
      image: 'none',
    });
    expect(Math.round(r.x + r.width - (b.x + b.width))).toBe(6);
    expect(Math.abs(r.y + r.height / 2 - (b.y + b.height / 2))).toBeLessThanOrEqual(0.5);
  });

  test('the type of a metric shows at once on pointing at its icon', async ({ page }) => {
    await open(page, PAGE('demo'));
    await card(page, 'metric').locator('[data-type="histogram"]').first().hover();
    await expect(page.getByRole('tooltip')).toContainText('Histogram', { timeout: 100 });
  });

  test('the label in hand stands whole beside Values where it has room, else with a sign for what is left out', async ({
    page,
  }) => {
    await open(page, PAGE('demo', 'http_requests_in_flight{service="checkout"}'));
    const of = card(page, 'value').locator('h3 + span > span');
    await expect(of).toHaveText('of service');
    for (const width of [1000, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const cut = (text: string) =>
        of.evaluate((e, t) => {
          e.textContent = t;
          return [e.scrollWidth - e.clientWidth, getComputedStyle(e).textOverflow] as const;
        }, text);
      expect(await cut('of cluster_name')).toEqual([0, 'ellipsis']);
      expect((await cut('of a_label_that_is_longer_than_the_list'))[0]).toBeGreaterThan(0);
    }
  });

  test('the page fills the window and doesn’t scroll', async ({ page }) => {
    for (const q of ['', 'http_requests_total']) {
      await open(page, PAGE('demo', q));
      await card(page, 'metric').getByRole('button').first().waitFor();
      expect(
        await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight),
      ).toBeLessThanOrEqual(0);
    }
  });
});

test('e2e:prom-page-keyboard: the first task by keys alone', async ({ page }) => {
  await open(page, PAGE('demo'));
  await card(page, 'label')
    .getByRole('button', { name: /^service, / })
    .waitFor();
  await page.keyboard.press('/');
  await page.keyboard.type('in flight');
  await page.keyboard.press('ArrowDown');
  await expect(card(page, 'metric').locator('[data-main]').first()).toBeFocused();
  await page.keyboard.press('Enter');
  await query(page).toBe('http_requests_in_flight');
  const chosen = page.getByRole('button', { name: 'http_requests_in_flight, gauge, chosen' });
  await expect(chosen).toBeFocused();
  await card(page, 'label')
    .getByRole('button', { name: /^service, 9/ })
    .waitFor();
  await page.keyboard.press('ArrowRight');
  // The label in hand, then a value of it.
  const service = card(page, 'label').locator('[data-key="service"] [data-main]');
  for (let i = 0; i < 6 && !(await service.evaluate((e) => e === document.activeElement)); i++)
    await page.keyboard.press('ArrowDown');
  await expect(service).toBeFocused();
  await page.keyboard.press('g');
  await query(page).toBe('avg by (service) (http_requests_in_flight)');
  await expect(service).toBeFocused();
  await page.keyboard.press('Enter');
  await card(page, 'value')
    .getByRole('button', { name: /^service checkout, / })
    .waitFor();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('x');
  await query(page).toMatch(/service!="/);
  await page.keyboard.press('Control+z');
  await query(page).toBe('avg by (service) (http_requests_in_flight)');
});

test('e2e:prom-page-phone: the lists are a sheet, and nothing scrolls sideways', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, PAGE('demo'));
  await expect(page.locator('[data-tray]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Lists' }).click();
  await card(page, 'metric')
    .getByRole('button', { name: /^http_requests_in_flight, / })
    .click();
  await query(page).toBe('http_requests_in_flight');
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-tray]')).toHaveCount(0);
  await addFunction(page, /^max, /);
  await query(page).toBe('max(http_requests_in_flight)');
  await expect(ready(page)).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
});

test('e2e:prom-page-start: as high as small panels, as many as fit, the others by scrolling', async ({
  page,
}) => {
  await open(page, PAGE('demo'));
  const tiles = page.locator('main ul > li:has([data-type])');
  await expect(tiles).toHaveCount(24);
  const heights = await tiles.evaluateAll((all) =>
    all.map((x) => x.getBoundingClientRect().height),
  );
  expect(new Set(heights.map(Math.round))).toEqual(new Set([160]));
  const line = (i: number) => tiles.nth(i).locator('[data-mini-line]');
  await expect(line(0)).toBeVisible();
  // Nothing is read for those that nobody sees.
  expect(await line(23).count()).toBe(0);
  await tiles.nth(23).scrollIntoViewIfNeeded();
  await expect(line(23)).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight),
  ).toBeLessThanOrEqual(0);
});

/** Small charts are the same height and stand at the same edge, whether they are there or not. */
test('e2e:prom-page-charts: each chart ends where the others do, and rows keep their place', async ({
  page,
}) => {
  await open(page, PAGE('demo'));
  const rows = card(page, 'metric').locator('[data-key]:has([data-mini])');
  await rows.first().waitFor();
  const places = () =>
    rows.evaluateAll((els) =>
      els.slice(0, 11).map((el) => {
        const mini = el.querySelector('[data-mini]')?.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        return [r.top, r.height, r.right - (mini?.right ?? 0), mini?.width].map((x) =>
          Math.round(Number(x)),
        );
      }),
    );
  const before = await places();
  await expect(rows.first().locator('[data-mini-line]')).toBeVisible();
  const after = await places();
  expect(after).toEqual(before);
  expect(new Set(after.map(([, h, right, w]) => `${h} ${right} ${w}`)).size).toBe(1);
  // Clear of the scroll bar.
  expect(after[0]?.[2]).toBeGreaterThanOrEqual(8);
  await rows.first().locator('[data-mini]').hover();
  await expect(page.getByRole('tooltip')).toContainText('series. The chart is');
});

for (const at of [
  { name: 'by keys', width: 1440, height: 900, keys: true },
  { name: 'on a phone', width: 390, height: 844, keys: false },
])
  test(`e2e:prom-page-top: 60 of many series, added up ${at.name}, and Undo`, async ({ page }) => {
    await page.setViewportSize(at);
    await open(page, PAGE('demo', 'stub_wide'));
    await expect(ready(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: '60 of 412 series' })).toBeVisible();
    const button = page.getByRole('button', { name: 'Average of all' });
    await expect(button).toBeInViewport({ ratio: 1 });
    // All of it can be pressed: nothing lies over it.
    await button.click({ trial: true });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
    if (at.keys) {
      await button.focus();
      await page.keyboard.press('Enter');
    } else await button.click();
    await query(page).toBe('avg(stub_wide)');
    await expect(button).toHaveCount(0);
    // The button is gone: the focus is on what takes its press back.
    const undo = page.getByRole('button', { name: 'Undo' }).first();
    await expect(undo).toBeFocused();
    if (at.keys) await page.keyboard.press('Enter');
    else await undo.click();
    await query(page).toBe('stub_wide');
    await expect(button).toBeVisible();
  });

test('e2e:prom-page-top: what isn’t an amount has an average, by keys', async ({ page }) => {
  await open(page, PAGE('demo', 'max by (pod) (rate(stub_wide[5m]))'));
  await expect(ready(page)).toBeVisible();
  await page.getByRole('button', { name: 'Average of all' }).focus();
  await page.keyboard.press('Enter');
  await query(page).toBe('avg(max by (pod) (rate(stub_wide[5m])))');
});

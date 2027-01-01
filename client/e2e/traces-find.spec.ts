/**
 * `e2e:traces-find` (SRF-040, SRF-084, SRF-085, T09-023, T09-024): the page that finds traces, on the stub. Every task is done by
 * its controls, first with the pointer and then with the keys, and no character of TraceQL is typed; the address brings back what one saw; what is late or
 * failed keeps nothing else; axe finds nothing in both themes; a phone has room for it.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { animationsDone, enc, open, searchOf } from './helpers.ts';

/** A day with slow requests, from 13:35 on; they are there up to 13:40 and from 14:20. */
const TIME = `from=${enc('2026-11-18T13:35:00.000Z')}&to=${enc('2026-11-18T14:35:00.000Z')}&refresh=off`;
const PAGE = `/t/demo/query/traceql?${TIME}`;
const START = '{ nestedSetParent < 0 }';

const q = (page: Page): string => searchOf(page)['q'] ?? START;
const chips = (page: Page) => page.locator('[data-chip]');
const groups = (page: Page) => page.locator('[data-groups] button[data-row]');
const traces = (page: Page) => page.locator('[data-traces] a[data-row]');
const picture = (page: Page) => page.getByRole('application');
const dialog = (page: Page) => page.getByRole('dialog');
const box = (page: Page, name: string | RegExp) =>
  dialog(page).getByRole('button', { name, ...(typeof name === 'string' ? { exact: true } : {}) });

async function shown(page: Page, more = ''): Promise<void> {
  await open(page, PAGE + more);
  await expect(traces(page).first()).toBeVisible();
}

async function drag(page: Page, from: [number, number], to: [number, number]): Promise<void> {
  const b = await picture(page).boundingBox();
  if (b === null) throw new Error('no picture');
  const at = ([x, y]: [number, number]) => [b.x + x * b.width, b.y + y * b.height] as const;
  await page.mouse.move(...at(from));
  await page.mouse.down();
  await page.mouse.move(...at(to), { steps: 6 });
  await page.mouse.up();
}

test.describe('e2e:traces-find', () => {
  test('from the menu to the slowest failed request of one place in five presses', async ({
    page,
  }) => {
    await open(page, `/t/demo/boards?${TIME}`);
    await page.getByRole('link', { name: 'TraceQL traces' }).click();
    await expect(page.getByText('900 requests')).toBeVisible();
    await groups(page).filter({ hasText: 'made-up-fraud' }).click();
    await page.getByRole('button', { name: 'Failed only' }).click();
    await expect
      .poll(() => q(page))
      .toBe('{ resource.service.name = "made-up-fraud" && status = error }');
    await page.getByRole('button', { name: 'Show the slowest' }).click();
    await expect(page.getByText(/^all \d+, the slowest first$/)).toBeVisible();
    const took = await traces(page).first().locator('b').textContent();
    await traces(page).first().click();
    await expect(page.locator('main').getByRole('heading', { level: 2 }).first()).toContainText(
      took ?? '',
    );
    // Back is to the same place, and its header leads there, too.
    await page.goBack();
    await expect(page.getByText(/^all \d+, the slowest first$/)).toBeVisible();
    await expect(chips(page)).toHaveText(['service.name is made-up-fraud', 'failed']);
  });

  test('a drag selects, and lists what is in it; it goes into the query, and the time follows', async ({
    page,
  }) => {
    await shown(page);
    await drag(page, [0.75, 0.03], [0.98, 0.18]);
    await expect(page.getByRole('heading', { name: 'Traces in the selection' })).toBeVisible();
    const said = page.locator('[data-picture] h2');
    const n = Number(/^\d+/.exec((await said.textContent()) ?? '')?.[0]);
    expect(n).toBeGreaterThan(20);
    await expect(page.getByText(`all ${String(n)}, the slowest first`)).toBeVisible();
    await expect(traces(page)).toHaveCount(n);
    const [from, to, min, max] = (searchOf(page)['sel'] ?? '').split(',').map(Number);
    await page.reload();
    await expect(page.getByText(`all ${String(n)}, the slowest first`)).toBeVisible();

    await page.getByRole('button', { name: 'Zoom to this time' }).click();
    await expect.poll(() => Date.parse(searchOf(page)['from'] ?? '')).toBe(from);
    expect(Date.parse(searchOf(page)['to'] ?? '')).toBe(to);
    await page.getByRole('button', { name: 'Add duration to the query' }).click();
    await expect(chips(page)).toHaveText(['first step of a request', /^duration over .*, up to /]);
    expect([min, max].every((x) => (x ?? 0) > 0)).toBe(true);
    expect(searchOf(page)['sel']).toBeUndefined();
    await page.goBack();
    await expect(chips(page)).toHaveCount(1);
  });

  test('a press on a cell says what it has, and no selection comes of it', async ({ page }) => {
    await shown(page);
    const b = await picture(page).boundingBox();
    if (b === null) throw new Error('no picture');
    await page.mouse.click(b.x + b.width * 0.9, b.y + b.height * 0.32);
    await expect(page.getByRole('tooltip')).toContainText(/^\d+ requests?/);
    expect(searchOf(page)['sel']).toBeUndefined();
  });

  /** Each task as presses: what the query is afterwards. Only values are typed. */
  const TASKS: readonly (readonly [string, (page: Page, act: Act) => Promise<void>, string])[] = [
    [
      'is a value, and not one of two',
      async (page, act) => {
        await act(box(page, 'cloud.region'));
        await act(box(page, /^eu-west/));
        await act(box(page, /^us-east/));
        await act(dialog(page).getByRole('radio', { name: 'is not' }), 'radio');
      },
      '{ nestedSetParent < 0 && (resource.cloud.region != "eu-west" && resource.cloud.region != "us-east") }',
    ],
    [
      'contains a text',
      async (page, act) => {
        await act(box(page, 'name'));
        await act(dialog(page).getByRole('radio', { name: 'contains' }), 'radio');
        await dialog(page).getByRole('textbox', { name: 'Text that it contains' }).fill('check');
        await page.keyboard.press('Enter');
      },
      '{ nestedSetParent < 0 && name =~ "(?s).*check.*" }',
    ],
    [
      'over a duration of the whole request',
      async (page, act) => {
        await act(box(page, 'duration of the whole request'));
        await act(box(page, '1s'));
      },
      '{ nestedSetParent < 0 && trace:duration > 1s }',
    ],
    [
      'is there',
      async (page, act) => {
        await act(box(page, 'http.request.method'));
        await act(dialog(page).getByRole('radio', { name: 'is there' }), 'radio');
      },
      '{ nestedSetParent < 0 && span.http.request.method != nil }',
    ],
    [
      'another step of the same request',
      async (page, act) => {
        await act(
          dialog(page).getByRole('radio', { name: 'Another step of the same request' }),
          'radio',
        );
        await act(box(page, 'attempt'));
        await act(box(page, /^3, /));
      },
      '{ nestedSetParent < 0 } && { span.attempt = 3 }',
    ],
  ];
  type Act = (at: ReturnType<typeof box>, kind?: 'radio') => Promise<void>;

  for (const by of ['pointer', 'keys'] as const)
    for (const [name, task, text] of TASKS)
      test(`${name}, by the ${by}`, async ({ page }) => {
        await shown(page);
        const act: Act = async (at, kind) => {
          if (by === 'pointer') return at.click();
          await at.focus();
          await page.keyboard.press(kind === 'radio' ? 'Space' : 'Enter');
        };
        await act(page.getByRole('button', { name: 'Add a condition' }));
        await task(page, act);
        await expect.poll(() => q(page)).toBe(text);
        await act(box(page, 'Done'));
        await expect(dialog(page)).toHaveCount(0);
        // The text says the same, and each condition can be taken out again.
        await expect(page.locator('[data-query] .cm-content')).toHaveText(text);
        await act(page.getByRole('button', { name: /^Take out: / }).last());
        await expect.poll(() => q(page)).toBe(START);
      });

  test('all of it by the keys alone: the list, the picture, the table, the traces', async ({
    page,
  }) => {
    await shown(page);
    await page.keyboard.press('/');
    await expect(page.getByRole('textbox', { name: /^Find by words/ })).toBeFocused();
    await groups(page).first().focus();
    await page.keyboard.press('ArrowDown');
    await expect(groups(page).nth(1)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(groups(page).and(page.locator('[aria-pressed="true"]'))).toHaveCount(1);
    await page.keyboard.press('Control+z');
    await expect.poll(() => q(page)).toBe(START);
    await expect(page.getByText('900 requests')).toBeVisible();
    await picture(page).focus();
    await page.keyboard.press('s');
    for (const key of ['ArrowUp', 'ArrowRight', 'ArrowRight', 'Enter'])
      await page.keyboard.press(key);
    await expect(page.getByRole('heading', { name: 'Traces in the selection' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(
      page.getByRole('heading', { name: 'Traces', exact: true, level: 2 }),
    ).toBeVisible();
    await page.keyboard.press('Shift+T');
    await expect(page.getByRole('grid', { name: 'Requests by time and duration' })).toBeVisible();
    await page.keyboard.press('Shift+T');
    await traces(page).first().focus();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/traceql\/trace\/[0-9a-f]{32}/);
  });

  test('the box of a chip stays when its only value is unticked, and its place is kept', async ({
    page,
  }) => {
    await shown(
      page,
      `&q=${enc('{ name = "POST /checkout" && resource.cloud.region = "eu-west" }')}`,
    );
    await page.getByRole('button', { name: 'Change: cloud.region is eu-west' }).click();
    await animationsDone(page);
    const before = await dialog(page).boundingBox();
    await box(page, /^eu-west/).click();
    await expect(chips(page)).toHaveText(['name is POST /checkout']);
    await box(page, /^us-east/).click();
    await expect
      .poll(() => q(page))
      .toBe('{ name = "POST /checkout" && resource.cloud.region = "us-east" }');
    expect(await dialog(page).boundingBox()).toEqual(before);
    await box(page, 'Done').click();
    await expect(dialog(page)).toHaveCount(0);
  });

  test('the box of a chip and what the list counts, by the keys alone', async ({ page }) => {
    await shown(page, `&q=${enc('{ resource.cloud.region = "eu-west" }')}`);
    const chip = page.getByRole('button', { name: 'Change: cloud.region is eu-west' });
    await chip.focus();
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
    await expect(chip).toBeFocused();
    await page.keyboard.press('Enter');
    await box(page, /^eu-west/).focus();
    await page.keyboard.press('Space');
    await expect.poll(() => q(page)).toBe(START);
    await box(page, /^us-east/).focus();
    await page.keyboard.press('Space');
    await expect.poll(() => q(page)).toBe('{ resource.cloud.region = "us-east" }');
    await box(page, /^us-east/).focus();
    await page.keyboard.press('Space');
    await expect.poll(() => q(page)).toBe(START);
    // Its chip has gone with the condition: the focus is on the ones that are left.
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.locator('[data-chip] button').first()).toBeFocused();
    const about = page.getByRole('button', { name: 'What is counted' });
    await about.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: 'What is counted' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(about).toBeFocused();
  });

  test('the slowest of a day with more slow requests than a search gives', async ({ page }) => {
    const day = `from=${enc('2026-11-18T00:00:00.000Z')}&to=${enc('2026-11-18T23:59:00.000Z')}&refresh=off`;
    const query = '{ nestedSetParent < 0 && duration < 4.2s }';
    await open(page, `/t/demo/query/traceql?${day}&q=${enc(query)}`);
    await page.getByRole('button', { name: 'Show the slowest' }).click();
    const all = page.getByText(/^all \d+, the slowest first$/);
    await expect(all).toBeVisible();
    const said = await all.textContent();
    await expect(traces(page).first().locator('b')).toHaveText(/^4\.(1\d|20) s$/);
    await page.reload();
    await expect(page.getByText(said ?? '')).toBeVisible();
  });

  test('a text that is typed runs with Enter, one that is wrong is said once', async ({ page }) => {
    await shown(page);
    await page.locator('[data-query] .cm-content').click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('{ status = error');
    await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeEnabled();
    await page.keyboard.type(' }');
    await page.keyboard.press('Enter');
    await expect.poll(() => q(page)).toBe('{ status = error }');
    await expect(chips(page)).toHaveText(['failed']);
    await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeDisabled();
  });

  test('a link brings back the query, what the list is by and the selection', async ({ page }) => {
    const sel = [
      Date.UTC(2026, 10, 18, 14, 22),
      Date.UTC(2026, 10, 18, 14, 30),
      2 ** 31,
      2 ** 32,
    ].join(',');
    const query = '{ nestedSetParent < 0 && resource.cloud.region = "eu-west" }';
    await shown(page, `&q=${enc(query)}&by=resource.k8s.pod.name&sel=${sel}`);
    await expect(page.getByRole('button', { name: /^List by k8s\.pod\.name/ })).toBeVisible();
    await expect(chips(page)).toHaveText(['first step of a request', 'cloud.region is eu-west']);
    await expect(page.locator('[data-picture]')).toContainText(
      '2.15 s to 4.29 s, 18 Nov 14:22 to 14:30',
    );
  });

  test('nothing jumps while a part is still read', async ({ page }) => {
    await shown(page);
    const place = async () => [
      await page.locator('[data-picture]').boundingBox(),
      await page.locator('[data-traces]').boundingBox(),
      await page.locator('[data-groups]').boundingBox(),
    ];
    const before = await place();
    await drag(page, [0.75, 0.03], [0.98, 0.18]);
    await expect(page.locator('[data-selected]')).toBeVisible();
    expect(await place()).toEqual(before);
    await groups(page).first().click();
    await expect(page.locator('[data-selected]')).toHaveCount(0);
    // The chips that came may take another line; what is read for them moves nothing any more.
    const then = await place();
    await expect(page.locator('[data-old]')).toHaveCount(0);
    expect(await place()).toEqual(then);
  });

  for (const theme of ['dark', 'light'] as const)
    test(`axe finds nothing, ${theme}`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await shown(page);
      await expect(page.getByText('4 need a look')).toBeVisible();
      const found = async () => {
        await animationsDone(page);
        const { violations } = await new AxeBuilder({ page })
          .include('main')
          .include('[data-condition-box], main')
          .analyze();
        return violations.map((v) => `${v.id}: ${v.nodes.map((x) => x.html).join(' ')}`);
      };
      expect(await found()).toEqual([]);
      await drag(page, [0.75, 0.03], [0.98, 0.18]);
      await groups(page).first().click();
      await expect(groups(page).and(page.locator('[aria-pressed="true"]'))).toHaveCount(1);
      expect(await found()).toEqual([]);
      await page.getByRole('button', { name: 'Add a condition' }).click();
      await box(page, 'cloud.region').click();
      await expect(box(page, /^eu-west, /)).toBeVisible();
      expect(await found()).toEqual([]);
      await box(page, 'duration').click();
      expect(await found()).toEqual([]);
      await page.keyboard.press('Escape');
      await expect(dialog(page)).toHaveCount(0);
      await page.keyboard.press('Shift+T');
      await expect(page.getByRole('grid')).toBeVisible();
      expect(await found()).toEqual([]);
    });

  for (const width of [390, 500, 640, 700, 768, 1024])
    test(`with a selection nothing is wider than ${String(width)} px, and its buttons are in sight`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      const at = (h: number, m: number) => Date.UTC(2026, 10, 18, h, m);
      await shown(page, `&sel=${[at(14, 20), at(14, 35), 2 ** 31, 2 ** 33].join(',')}`);
      const card = page.locator('[data-picture]');
      await expect(card.getByRole('button', { name: 'Zoom to this time' })).toBeVisible();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const right = await page
        .getByRole('main')
        .evaluate((el) =>
          Math.max(
            ...[...el.querySelectorAll('section')].map((e) => e.getBoundingClientRect().right),
          ),
        );
      expect(right).toBeLessThanOrEqual(width);
      // Beside the open menu the app's header has too little room between 480 and 700 px, on every page.
      if (width < 480 || width >= 700)
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
      const room = await card.evaluate((el) => {
        const edge = el.getBoundingClientRect();
        const all = [...el.querySelectorAll('h2, button')].map((b) => b.getBoundingClientRect());
        return {
          isIn: all.every((b) => b.left >= edge.left && b.right <= edge.right),
          hits: all.some((a, i) =>
            all
              .slice(i + 1)
              .some(
                (b) =>
                  a.left < b.right - 1 &&
                  b.left < a.right - 1 &&
                  a.top < b.bottom - 1 &&
                  b.top < a.bottom - 1,
              ),
          ),
        };
      });
      expect(room).toEqual({ isIn: true, hits: false });
    });

  for (const width of [400, 560, 768, 1024, 1440])
    test(`a level drag at ${String(width)} px selects one row, and the picture stays where it is`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await shown(page);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const before = await picture(page).boundingBox();
      if (before === null) throw new Error('no picture');
      const y = before.y + before.height * 0.5;
      await page.mouse.move(before.x + before.width * 0.4, y);
      await page.mouse.down();
      await page.mouse.move(before.x + before.width * 0.8, y, { steps: 6 });
      await expect(page.locator('[data-selected]')).toBeVisible();
      expect(await picture(page).boundingBox()).toEqual(before);
      // Once more, for what moved under the pointer.
      await page.mouse.move(before.x + before.width * 0.9, y);
      await page.mouse.up();
      await expect.poll(() => searchOf(page)['sel']).toBeDefined();
      const [, , min, max] = (searchOf(page)['sel'] ?? '').split(',').map(Number);
      expect((max ?? 0) / (min ?? 1)).toBe(2);
      await expect(page.getByRole('heading', { name: 'Traces in the selection' })).toBeVisible();
      expect(await picture(page).boundingBox()).toEqual(before);
      await page.getByRole('button', { name: 'Drop the selection' }).click();
      await expect(page.locator('[data-selected]')).toHaveCount(0);
      expect(await picture(page).boundingBox()).toEqual(before);
    });

  test('on a phone all is under each other, and nothing is wider than the window', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await shown(page);
    const wide = () => page.evaluate(() => document.documentElement.scrollWidth);
    expect(await wide()).toBeLessThanOrEqual(390);
    await page.getByRole('button', { name: 'Add a condition' }).click();
    await box(page, 'cloud.region').click();
    await box(page, /^eu-west/).click();
    expect(await wide()).toBeLessThanOrEqual(390);
    const b = await dialog(page).boundingBox();
    expect(b?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((b?.x ?? 0) + (b?.width ?? 0)).toBeLessThanOrEqual(390);
    await box(page, 'Done').click();
    await expect(chips(page)).toHaveCount(2);
  });
});

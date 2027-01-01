/**
 * `e2e:trace-page` (SRF-042, SRF-086, T23-042 to T23-044): the page of one trace on the stub. Drag, wheel, buttons, bar and
 * keys move it as approved; its address brings back what one saw; 100,000 steps open; all of it works by the keys and
 * without a finding of axe.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { animationsDone, open, searchOf } from './helpers.ts';

const id = (n: number): string => `7ace${String(n).padStart(28, '0')}`;
const PAGE = (n: number, more = ''): string =>
  `/t/demo/query/traceql/trace/${id(n)}?from=now-1h&to=now&refresh=off${more}`;

/** The names' column and the room at the right, px. */
const NAMES = 178;
const RIGHT = 14;
/** `typical` takes 2.84 s. */
const LONG = 2_840_000;

const lanes = (page: Page) => page.getByRole('application');
/** The details of a step. */
const details = (page: Page) => page.locator('[data-trace-step]');
/** The lanes have moved aside for them. */
const aside = (page: Page) => page.locator('[data-room] [data-trace-step]');
const moment = (page: Page) => page.getByRole('region', { name: 'At this moment' });
const sentence = (page: Page) => page.locator('main').getByRole('heading', { level: 2 }).first();

async function shown(page: Page, n: number, more = ''): Promise<void> {
  await open(page, PAGE(n, more));
  await expect(lanes(page)).toBeVisible();
}

/** What is in sight, µs, from the address once the view rests. */
function view(page: Page): readonly [number, number] {
  const [from = 0, to = LONG] = (searchOf(page)['view'] ?? '')
    .split('-')
    .filter(Boolean)
    .map(Number);
  return [from, to];
}

async function box(page: Page) {
  const b = await lanes(page).boundingBox();
  if (b === null) throw new Error('no lanes');
  const plot = b.width - NAMES - RIGHT;
  return { ...b, plot, at: (part: number) => b.x + NAMES + part * plot };
}

test.describe('e2e:trace-page', () => {
  test('the wheel zooms at the pointer, a drag moves and never chooses, the lanes stay where they are', async ({
    page,
  }) => {
    await shown(page, 1);
    const b = await box(page);
    const y = b.y + 300;
    await page.mouse.move(b.at(0.5), y);
    await page.mouse.wheel(0, -600);
    await expect.poll(() => view(page)).not.toEqual([0, LONG]);
    const [from, to] = view(page);
    // e^1.2 times closer, and the middle stays under the pointer.
    expect((to - from) / LONG).toBeCloseTo(Math.exp(-1.2), 2);
    expect((from + to) / 2 / LONG).toBeCloseTo(0.5, 2);

    const chosen = await moment(page).textContent();
    await page.mouse.down();
    await page.mouse.move(b.at(0.5) - 150, y + 60, { steps: 6 });
    // Held still, it doesn't run on.
    await page.waitForTimeout(120);
    await page.mouse.up();
    await expect.poll(() => view(page)[0]).toBeGreaterThan(from);
    const [moved, end] = view(page);
    expect(end - moved).toBeCloseTo(to - from, -2);
    expect(((moved - from) / (to - from)) * b.plot).toBeCloseTo(150, -1);
    expect(await moment(page).textContent()).toBe(chosen);
  });

  test('a throw runs on and settles inside the trace', async ({ page }) => {
    await shown(page, 1, '&view=1000000-1500000');
    const b = await box(page);
    await page.mouse.move(b.at(0.8), b.y + 200);
    await page.mouse.down();
    await page.mouse.move(b.at(0.3), b.y + 200, { steps: 4 });
    await page.mouse.up();
    await expect.poll(() => view(page)[0]).toBeGreaterThan(1_250_000 + 20_000);
    for (let i = 0; i < 4; i++) {
      await page.mouse.move(b.at(0.95), b.y + 200);
      await page.mouse.down();
      await page.mouse.move(b.at(0.02), b.y + 200, { steps: 4 });
      await page.mouse.up();
    }
    await expect.poll(() => view(page)[1]).toBe(LONG);
  });

  test('a press chooses, a double-click fits, the buttons and the bar move', async ({ page }) => {
    await shown(page, 1);
    const b = await box(page);
    // The second attempt, 1139 to 1728 ms, in the lane that is highest.
    const fraud = b.y + b.height * 0.72;
    await page.mouse.click(b.at(1.4 / 2.84), fraud);
    await expect(moment(page)).toContainText('At 1.4');
    await expect(moment(page)).toContainText('wait for connection');
    await page.mouse.dblclick(b.at(1.4 / 2.84), fraud);
    await expect.poll(() => view(page)[0]).toBeGreaterThan(1_040_000);
    const [from, to] = view(page);
    expect(from).toBeCloseTo(1_139_000 - 0.15 * 589_000, -4);
    expect(to).toBeCloseTo(1_728_000 + 0.15 * 589_000, -4);

    await expect(aside(page)).toBeVisible();
    await page.getByRole('button', { name: 'Zoom out' }).click();
    await expect.poll(() => view(page)[1] - view(page)[0]).toBeCloseTo(2 * (to - from), -4);
    const bar = page.locator('[title="Drag to move through the trace"]');
    const track = await bar.boundingBox();
    if (track === null) throw new Error('no bar');
    await page.mouse.click(track.x + 3, track.y + track.height / 2);
    await expect.poll(() => view(page)[0]).toBe(0);
    await page.getByRole('button', { name: 'Show all' }).click();
    await expect.poll(() => searchOf(page)['view']).toBeUndefined();
    await expect(page.getByRole('button', { name: 'Show all' })).toBeDisabled();
  });

  test('a press on a step opens its details beside the lanes, the arrows go on from there', async ({
    page,
  }) => {
    await shown(page, 1);
    const b = await box(page);
    const fraud = b.y + b.height * 0.72;
    await page.mouse.click(b.at(2.2 / 2.84), fraud);
    const sheet = details(page);
    await expect(sheet.getByRole('heading', { name: 'wait for connection' })).toBeVisible();
    // The lanes make room once no second click can come: nothing of them is under the details.
    const right = async (): Promise<number> => {
      const l = await lanes(page).boundingBox();
      return (l?.x ?? 0) + (l?.width ?? 0);
    };
    await expect
      .poll(async () => ((await sheet.boundingBox())?.x ?? 0) - (await right()))
      .toBeGreaterThan(0);
    const first = searchOf(page)['step'];
    // The focus stayed in the lanes, and the details follow.
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => searchOf(page)['step']).not.toBe(first);
    await expect(sheet).toBeVisible();
    // Beside a step it closes; one Back brings the last one, one more leaves none.
    await page.mouse.click((await right()) - 3, b.y + b.height - 3);
    await expect(sheet).toHaveCount(0);
    expect(searchOf(page)['step']).toBeUndefined();
    await page.goBack();
    await expect(sheet).toBeVisible();
    await page.goBack();
    await expect(sheet).toHaveCount(0);
    await expect.poll(async () => (await right()) > b.x + b.width - 3).toBe(true);
  });

  test('a double-click on a step fits it, also where its details open', async ({ page }) => {
    await shown(page, 1);
    const b = await box(page);
    await page.mouse.dblclick(b.at(2.2 / 2.84), b.y + b.height * 0.72);
    await expect.poll(() => view(page)[0]).toBeGreaterThan(1_700_000);
    await expect(aside(page)).toBeVisible();
    // Esc closes them first, then shows all.
    await page.keyboard.press('Escape');
    await expect(details(page)).toHaveCount(0);
    expect(view(page)[0]).toBeGreaterThan(1_700_000);
    await page.keyboard.press('Escape');
    await expect.poll(() => searchOf(page)['view']).toBeUndefined();
  });

  test('from a caller and a finding the details go on, and the keys still work after them', async ({
    page,
  }) => {
    await shown(page, 1);
    const b = await box(page);
    await page.mouse.click(b.at(2.2 / 2.84), b.y + b.height * 0.72);
    await expect(aside(page)).toBeVisible();
    await details(page)
      .getByRole('button', { name: /^made-up-fraud load features/ })
      .press('Enter');
    await expect(details(page).getByRole('heading', { name: 'load features' })).toBeFocused();
    await page.getByRole('button', { name: /^18 in a row/ }).click();
    await expect(details(page).getByRole('heading', { name: 'SELECT stock' })).toBeVisible();
    await details(page).getByRole('button', { name: 'Close' }).click();
    await expect(details(page)).toHaveCount(0);
    await expect(lanes(page)).toBeFocused();
  });

  /** Row `n` of a trace that is shown as rows, 24 px each: its name, or a moment of it. */
  const ROW = 24;
  const rowY = (b: { readonly y: number }, n: number): number => b.y + 30 + n * ROW + ROW / 2;
  const scrolled = (page: Page) =>
    lanes(page).evaluate((el) => el.parentElement?.scrollTop ?? Number.NaN);

  test('a trace of one service has a row for each step: the wheel scrolls over the names and zooms beside them', async ({
    page,
  }) => {
    await shown(page, 9);
    await expect(page.getByRole('button', { name: /^One row for each step/ })).toBeVisible();
    const b = await box(page);
    expect(await scrolled(page)).toBe(0);
    await page.mouse.move(b.x + 120, b.y + 300);
    await page.mouse.wheel(0, 120);
    await expect.poll(() => scrolled(page)).toBeGreaterThan(50);
    expect(searchOf(page)['view']).toBeUndefined();
    const top = await scrolled(page);
    await page.mouse.move(b.x + b.width * 0.6, b.y + 300);
    await page.mouse.wheel(0, -300);
    await expect.poll(() => searchOf(page)['view']).toBeDefined();
    expect(await scrolled(page)).toBe(top);
    // A drag down brings the rows above back, and leaves the time alone.
    const was = searchOf(page)['view'];
    await page.mouse.down();
    await page.mouse.move(b.x + b.width * 0.6 + 25, b.y + 300 + top + 40, { steps: 10 });
    await page.mouse.up();
    await expect.poll(() => scrolled(page)).toBe(0);
    expect(searchOf(page)['view']).toBe(was);
    await expect(details(page)).toHaveCount(0);
    // The bar at the foot stands under the plot, its thumb under the part in sight.
    const bar = await page.locator('[title="Drag to move through the trace"]').boundingBox();
    expect(bar?.x).toBeCloseTo(b.x + 360, 0);
  });

  test('a press on a name opens the step, on that of a run its steps; by the keys, too', async ({
    page,
  }) => {
    await shown(page, 9);
    const b = await box(page);
    await page.mouse.click(b.x + 120, rowY(b, 9));
    await expect(page.getByText('12 steps folded into 1 row')).toBeVisible();
    await page.mouse.click(b.x + 120, rowY(b, 11));
    await expect(details(page).getByRole('heading', { name: 'SELECT stock' })).toBeVisible();
    await expect(details(page)).toContainText('line2');
    await expect(aside(page)).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await expect(details(page)).toContainText('line3');
    await page.keyboard.press('Escape');
    await expect(details(page)).toHaveCount(0);
    await page.keyboard.press(' ');
    await expect(page.getByText('30 steps folded into 2 rows')).toBeVisible();
    // A finding leads to a step that is out of sight.
    await page.getByRole('button', { name: /^12 in a row/ }).click();
    await expect.poll(() => scrolled(page)).toBeGreaterThan(0);
  });

  test('six workers side by side with 1,000 queries each: it opens, and answers', async ({
    page,
  }) => {
    await shown(page, 11);
    await expect(page.getByText('6,000 steps folded into 6 rows')).toBeVisible();
    await lanes(page).press('ArrowDown');
    await page.getByRole('button', { name: 'Zoom in' }).click();
    await expect.poll(() => searchOf(page)['view']).toBeDefined();
  });

  test('10,000 steps of one service: who held them is in sight, and any trace can be shown so', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await shown(page, 10);
    await expect(page.getByText(/^10,508 steps folded into 3 rows$/)).toBeVisible();
    await expect(moment(page)).toContainText('wait for lock');
    const b = await box(page);
    await page.mouse.click(b.x + 120, b.y + 30 + 3.5 * 30);
    await expect(page.getByText(/steps folded into 2 rows$/)).toBeVisible();
    await lanes(page).press('e');
    await expect.poll(() => scrolled(page)).toBeGreaterThan(10_000);

    await shown(page, 1, '&split=rows');
    await expect(sentence(page)).toContainText('made-up-fraud held this request');
    await page.getByRole('button', { name: /^One row for each step/ }).click();
    await page.getByRole('menuitemradio', { name: /^service\.name/ }).click();
    await expect.poll(() => searchOf(page)['split']).toBe('resource.service.name');
  });

  test('under reduced motion every move is a cut', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await shown(page, 1);
    await page.getByRole('button', { name: 'Zoom in' }).click();
    // Told once, at the end: at the first look it is there.
    await expect.poll(() => view(page)).toEqual([LONG / 4, (LONG * 3) / 4]);
  });

  test('the address brings the view, the split and the open step back, and Back undoes one', async ({
    page,
  }) => {
    await shown(page, 1, '&split=name&step=4ad91ee0fec74f83&view=400000-1200000');
    await expect(sentence(page)).toContainText('wait for connection held this request');
    const sheet = page.getByRole('complementary', { name: 'wait for connection' });
    await expect(sheet).toContainText('pool.waiting');
    await expect(page.getByRole('button', { name: 'Show all' })).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    expect(searchOf(page)).toMatchObject({ split: 'name', view: '400000-1200000' });
    await page.goBack();
    await expect(sheet).toBeVisible();
  });

  test('by the keys alone: along the path, closer, a step, another split, the table', async ({
    page,
  }) => {
    await shown(page, 1);
    await lanes(page).focus();
    await page.keyboard.press('ArrowRight');
    await expect(moment(page)).toContainText('At 1.044 s');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('f');
    await expect.poll(() => view(page)[0]).toBeGreaterThan(380_000);
    const [from] = view(page);
    await page.keyboard.press('Shift+ArrowRight');
    await expect.poll(() => view(page)[0]).toBeGreaterThan(from);
    await page.keyboard.press('Home');
    await expect.poll(() => searchOf(page)['view']).toBeUndefined();
    await page.keyboard.press('Enter');
    const sheet = page.getByRole('complementary', { name: 'wait for connection' });
    await expect(sheet.getByRole('heading', { name: 'wait for connection' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(lanes(page)).toBeFocused();
    await page.keyboard.press('Shift+T');
    await expect(page.getByRole('grid', { name: 'Steps of the trace' })).toBeVisible();
    await page.keyboard.press('Shift+T');
    await page.getByRole('button', { name: /: change what the lanes are$/ }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu')).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect.poll(() => searchOf(page)['split']).toBe('resource.k8s.pod.name');
  });

  test('100,000 steps open, each is counted, and closer they are drawn one by one', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await shown(page, 2);
    await expect(page.getByText(/^100,000 steps in/)).toBeVisible();
    // The first step is the only one that stands alone.
    await expect(page.getByText('99,999 steps drawn as how many work at once')).toBeVisible();
    const b = await box(page);
    await page.mouse.move(b.at(0.5), b.y + 200);
    for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -600);
    await expect(page.getByText(/steps drawn as how many work at once/)).toHaveCount(0);
  });

  for (const [n, words] of [
    [3, /held this trace|No single step stands out/],
    [4, /^made-up-cart held this request/],
    [5, /^read held this trace/],
    [9, /^SELECT stock held this request/],
    [6, /^made-up-packing held/],
    [7, /^At least 250,000 steps\. Too large/],
  ] as const)
    test(`trace ${String(n)} says what it can`, async ({ page }) => {
      test.setTimeout(90_000);
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await shown(page, n);
      await expect(sentence(page)).toHaveText(words);
      await animationsDone(page);
      expect(errors).toEqual([]);
    });

  for (const theme of ['dark', 'light'] as const)
    test(`axe finds nothing, ${theme}`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await shown(page, 1);
      const found = async () => {
        await animationsDone(page);
        const { violations } = await new AxeBuilder({ page }).include('main').analyze();
        return violations.map((v) => `${v.id}: ${v.nodes.map((x) => x.html).join(' ')}`);
      };
      expect(await found()).toEqual([]);
      await page.getByRole('button', { name: 'Open step' }).click();
      await expect(page.getByRole('complementary', { name: 'wait for connection' })).toContainText(
        'pool.waiting',
      );
      expect(await found()).toEqual([]);
      await page.keyboard.press('Escape');
      await page.keyboard.press('Shift+T');
      await expect(page.getByRole('grid')).toBeVisible();
      expect(await found()).toEqual([]);
      await shown(page, 9);
      expect(await found()).toEqual([]);
    });

  for (const n of [1, 9])
    test(`on a phone trace ${String(n)} keeps a height, and nothing is wider than the window`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await shown(page, n);
      const b = await box(page);
      expect(b.height).toBeGreaterThanOrEqual(n === 1 ? 280 : 260);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        390,
      );
      for (const li of await page.getByRole('listitem').all()) {
        const r = await li.boundingBox();
        if (r !== null && r.y > 60) expect(r.x + r.width).toBeLessThanOrEqual(390);
      }
    });
});

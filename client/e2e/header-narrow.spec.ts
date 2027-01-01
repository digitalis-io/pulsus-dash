/**
 * `e2e:header-narrow` (VL-017): in a narrow window, with the menu open or folded, the page header gives way to the room beside the
 * menu: nothing of it reaches past the edge or lies over something else, and the name, the mark of silences, the time, the refresh and the user menu are all in sight.
 */
import { expect, test, type Page } from '@playwright/test';
import { seedTree, type TreeSeed } from './boardTreeKit.ts';
import { animationsDone, EXPLORE_RESULT, LOGS_RESULT, open, T } from './helpers.ts';
import { seedSilences } from './silenceSeeds.ts';

const LONG = 'Service overview of everything we look after for the other teams';
const SEED: TreeSeed = {
  folders: [
    ['infra', 'Infrastructure'],
    ['kafka', 'Kafka', 'infra'],
  ],
  boards: [['long', LONG, 'kafka']],
};
const SOON = [
  {
    uid: 'x',
    scope: { rules: ['disk-full'] },
    schedule: { from: T - 52 * 60_000, until: T + 8 * 60_000 },
    reason: 'Disk is being replaced',
  },
];
const CUSTOM = 'from=2026-11-18T23:03:00.000Z&to=2026-11-19T13:03:35.000Z&refresh=30s';
const PAGES = [
  '/t/demo/boards',
  '/t/demo/board/long',
  '/t/demo/board/long/history',
  EXPLORE_RESULT,
  LOGS_RESULT,
  '/t/demo/query/traceql',
  '/t/demo/alerts/history',
  '/t/demo/alerts/rules',
  '/t/demo/alerts/rules/new',
  '/t/demo/admin',
];
const custom = (url: string): string => {
  const [path = '', query = ''] = url.split('?');
  const rest = query.split('&').filter((p) => p !== '' && !/^(from|to|refresh)=/.test(p));
  return `${path}?${[CUSTOM, ...rest].join('&')}`;
};

/** What of the header is past the edge, or over something else. What a page shows below it is not looked at. */
const wrong = (page: Page) =>
  page.evaluate(() => {
    const out: string[] = [];
    const root = document.documentElement;
    const header = document.querySelector('header') as HTMLElement;
    const bar = header.getBoundingClientRect();
    if (bar.right > root.clientWidth + 0.5) out.push(`header ${String(bar.right)}`);
    if (header.scrollWidth > header.clientWidth) out.push(`in it ${String(header.scrollWidth)}`);
    const seen = [
      ...header.querySelectorAll('h1, a, button, [data-silence-mark], [role="group"]'),
    ].filter((e) => {
      const b = e.getBoundingClientRect();
      // The heading of a page with a switch in its place is for screen readers.
      return b.width > 1 && b.height > 1 && e.checkVisibility();
    });
    for (const e of seen) {
      const b = e.getBoundingClientRect();
      const name = e.getAttribute('aria-label') ?? e.textContent.slice(0, 30);
      if (b.left < bar.left || b.right > bar.right || b.top < bar.top || b.bottom > bar.bottom + 1)
        out.push(`out: ${name}`);
      for (const o of seen) {
        if (o === e || o.contains(e) || e.contains(o)) continue;
        const c = o.getBoundingClientRect();
        if (b.left < c.right - 1 && c.left < b.right - 1 && b.top < c.bottom && c.top < b.bottom)
          out.push(`over: ${name} / ${o.getAttribute('aria-label') ?? o.textContent.slice(0, 30)}`);
      }
    }
    return out;
  });

test.describe('e2e:header-narrow', () => {
  for (const menu of ['expanded', 'collapsed'])
    for (const width of [390, 500, 560, 640, 700, 768, 1024])
      test(`${String(width)} px, the menu ${menu}: everything fits`, async ({ page }) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width, height: 800 });
        await page.addInitScript((m) => {
          localStorage.setItem('pulsus-dash.sidebar', m);
        }, menu);
        await seedTree(page, SEED);
        await seedSilences(page, SOON);
        const bad: Record<string, string[]> = {};
        for (const url of PAGES.flatMap((p) => [p, custom(p)])) {
          await open(page, url);
          await page.waitForLoadState('networkidle');
          await expect(page.locator('[data-silence-mark]')).toContainText('1 ends in 8 min');
          const header = page.getByRole('banner');
          if (url.includes('/board/long') && !url.includes('/history'))
            await header.getByRole('button', { name: 'Move or copy this board' }).waitFor();
          await animationsDone(page);
          const found = await wrong(page);
          const name = await header.getByRole('heading', { level: 1 }).boundingBox();
          const hasSwitch = (name?.width ?? 0) <= 1;
          if (!hasSwitch && (name?.width ?? 0) < 40) found.push(`name ${String(name?.width)}`);
          for (const control of [
            header.getByRole('link', { name: '1 silence now' }),
            header.getByRole('button', { name: 'Refresh now' }),
            header.getByRole('button', { name: /^Auto-refresh interval/ }),
            header.getByRole('button', { name: /user menu/ }),
          ])
            if (!(await control.isVisible())) found.push(`away: ${control.toString()}`);
          if (found.length > 0) bad[url] = found;
        }
        expect(bad).toEqual({});
        // A page with little in it is as wide as the window, so what scrolls sideways elsewhere is not the header.
        await open(page, custom('/t/demo/alerts/rules/new'));
        const wider = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(wider).toBeLessThanOrEqual(0);
      });

  test('the longest range, years long, leaves a board its name and its buttons', async ({
    page,
  }) => {
    await seedTree(page, SEED);
    await seedSilences(page, SOON);
    const url =
      '/t/demo/board/long?from=2025-09-18T22:03:00.000Z&to=2026-11-19T13:03:35.000Z&refresh=30s';
    const bad: Record<string, string[]> = {};
    for (const menu of ['expanded', 'collapsed']) {
      await page.addInitScript((m) => {
        localStorage.setItem('pulsus-dash.sidebar', m);
      }, menu);
      await page.setViewportSize({ width: 1024, height: 800 });
      await open(page, url);
      await page.getByRole('button', { name: 'Move or copy this board' }).waitFor();
      await expect(page.locator('[data-silence-mark]')).toContainText('1 ends in 8 min');
      await animationsDone(page);
      // All around the limits, by the room beside the menu.
      const from = menu === 'expanded' ? 1100 : 944;
      for (let width = from; width >= from - 140; width -= 4) {
        await page.setViewportSize({ width, height: 800 });
        const found = await wrong(page);
        const name = await page.getByRole('banner').getByRole('heading').boundingBox();
        if ((name?.width ?? 0) < 40) found.push(`name ${String(name?.width)}`);
        if (found.length > 0) bad[`${menu} ${String(width)}`] = found;
      }
    }
    expect(bad).toEqual({});
  });

  test('a range that is shown short is whole in its button’s name, and opens', async ({ page }) => {
    await page.setViewportSize({ width: 560, height: 800 });
    await open(page, custom('/t/demo/boards'));
    const range = page.getByRole('banner').getByRole('button', { name: /18 Nov.*19 Nov/ });
    await expect(range).toBeInViewport({ ratio: 1 });
    await range.click();
    await expect(page.getByRole('dialog', { name: 'Time range' })).toBeVisible();
  });

  test('what sticks under the header goes by its height', async ({ page }) => {
    await page.setViewportSize({ width: 560, height: 800 });
    await open(page, '/t/demo/boards');
    const bar = () => page.getByRole('banner').boundingBox();
    await expect.poll(async () => (await bar())?.height).toBe(88);
    await page.getByRole('button', { name: /collapse sidebar/i }).click();
    await expect.poll(async () => (await bar())?.height).toBe(56);
  });
});

/**
 * `e2e:a11y-rooms` keyboard script (plan #57 §5.3, IA-015, T01-007, T08-008, INT-032; plan #58 L22;
 * plan #61 Part B L23–L28, Appendix B-A §A.5; Part C L29–L31, Appendix C-A §A.3; plan #63 L32;
 * plan #66 Part C L33; plan #67 L34): loops L1–L37, keyboard only, as nine independent parts,
 * K1–K9 (#130, #411). Input goes through `press` and `type` of `keyboardCoverage.ts` (ESLint bans other input
 * here). Each part that passes writes what it collected, operated and visited (`keyboardParts.ts`);
 * the coverage check over all nine (`scripts/keyboard-coverage.ts`, run by the reporter at the end of
 * a full run and by CI over the merged shards) fails on any control never operated and any state
 * never visited.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { E2E_TIMEOUTS } from '../config/e2eShards.ts';
import { boardSteps } from './keyboardBoards.ts';
import { logqlLoop, promqlLoop } from './keyboardExplore.ts';
import { keyboardHarness, OUTSIDE_TREE, type KeyboardHarness } from './keyboardCoverage.ts';
import {
  COVERAGE_DIR,
  coverageFileName,
  drainElsewhere,
  drainSkip,
  type KeyboardPart,
  type PartCoverage,
} from './keyboardParts.ts';
import { script, TRIGGER, type Script } from './keyboardScript.ts';
import { silenceLoop } from './keyboardSilences.ts';
import { styleSection } from './keyboardStyle.ts';
import {
  enc,
  GALLERY_FROM,
  GALLERY_IDS,
  GALLERY_TO,
  GALLERY_URL,
  ORIGIN,
  T,
  timeTrigger,
} from './helpers.ts';

const QUICK = [
  ['5m', 'Last 5 minutes'],
  ['15m', 'Last 15 minutes'],
  ['30m', 'Last 30 minutes'],
  ['1h', 'Last 1 hour'],
  ['3h', 'Last 3 hours'],
  ['6h', 'Last 6 hours'],
  ['12h', 'Last 12 hours'],
  ['24h', 'Last 24 hours'],
  ['2d', 'Last 2 days'],
  ['7d', 'Last 7 days'],
  ['30d', 'Last 30 days'],
] as const;
const INTERVALS = ['off', '10s', '30s', '1m', '5m', '15m'] as const;
const INTERVAL_LABEL: Record<(typeof INTERVALS)[number], string> = {
  off: 'Off',
  '10s': '10s',
  '30s': '30s',
  '1m': '1m',
  '5m': '5m',
  '15m': '15m',
};
/** b-1's panels in L24, split between K3 and K6. */
const B1_FIRST = ['Request rate', 'Error ratio'] as const;
const B1_SECOND = ['Errors', 'Request latency'] as const;
const NOV_18 = `from=${enc('2026-11-18T09:00:00.000Z')}&to=${enc('2026-11-18T10:00:00.000Z')}`;
const AT_10_11 = `from=${enc('2026-11-19T10:00:00.000Z')}&to=${enc('2026-11-19T11:00:00.000Z')}&refresh=off`;

declare global {
  interface Window {
    __copied: string[];
  }
}

// The trace keeps the list of actions without a picture of the whole page before and after each of
// them: there are thousands, and the pictures took longer than the keys.
test.use({ trace: { mode: 'retain-on-failure', snapshots: false, screenshots: false } });

test.describe('e2e:a11y-rooms keyboard', () => {
  // Nine independent parts (#130), run in parallel and in any CI shard; the coverage rule holds over
  // the union of their files (scripts/keyboard-coverage.ts). No retry: the traversal is
  // deterministic, so a retry only hides a real failure.
  test.describe.configure({ mode: 'parallel', retries: 0 });
  // The script reads the topmost overlay after each key: under motion a closing popover or dialog
  // stays in the page for its exit (#308, #310, #311), so reads raced it and a snapshot could wait
  // for a root that had gone. Without motion overlays mount and unmount in one frame (kit-chrome
  // covers the motion).
  test.use({ reducedMotion: 'reduce' });
  part('K1', 'shell and chart frames (L1–L22)', ['@kbd', '@kbd-a'], (s) => shellLoops(s));
  part('K2', 'panel editor (L27)', ['@kbd', '@kbd-a'], (s) => boardSteps(s).editor());
  // K8 is K2's second half: the editor's Style section (#411), whose controls the other parts'
  // drains leave to it (`DRAIN_OWNED`); in K2 they took it past its 30-minute timeout.
  // It has the board list too, which would make K3 the longest part.
  part(
    'K8',
    'panel editor Style section, board list (L27 Style, L23)',
    ['@kbd', '@kbd-a'],
    async (s) => {
      await styleSection(s);
      await boardSteps(s).boardList();
    },
  );
  // K3 and K6 are the two halves of the `kbd-b` shard, split inside L24 b-1 when K3 alone neared
  // its 30-minute timeout: K3 takes b-1's first two panels, K6 the other two and the View drain.
  part(
    'K3',
    'log panels, Inspector and b-1 view tools 1 (L34, L35, L24 b-1)',
    ['@kbd', '@kbd-b'],
    async (s) => {
      const b = boardSteps(s);
      await b.logPanels();
      await b.inspector();
      await b.viewTools('b-1', { titles: B1_FIRST, view: false });
    },
  );
  part(
    'K6',
    'b-1 view tools 2, legend colours, folders (L24 b-1, L27, L37)',
    ['@kbd', '@kbd-b'],
    async (s) => {
      const b = boardSteps(s);
      await b.folders();
      await b.viewTools('b-1', { titles: B1_SECOND, shell: false });
      await b.legendColours();
    },
  );
  // K4 and K7 are the two halves of the `kbd-c` shard, split at the L24/L25 boundary (plan §3.5).
  // K4 has the PromQL page too: with the functions of a query it took K5 past its timeout.
  part('K4', 'b-3 and b-2 view tools, PromQL (L24 b-3 b-2, L32)', ['@kbd', '@kbd-c'], async (s) => {
    const b = boardSteps(s);
    await b.viewTools('b-3');
    await b.viewToolsB2();
    await promqlLoop(s);
  });
  part('K7', 'toolbar, edit layout (L25, L26)', ['@kbd', '@kbd-c'], async (s) => {
    const b = boardSteps(s);
    await b.toolbar();
    await b.editLayout();
  });
  part('K5', 'guard, sections, variables, filters, LogQL (L28–L31, L33)', ['@kbd'], async (s) => {
    const b = boardSteps(s);
    await b.guardAndConflict();
    await b.sections();
    await b.variables();
    await b.filters();
    await logqlLoop(s);
  });
  // K9 has the other pages of alerts too: with them K1 was the longest part.
  part('K9', 'silences, alerts (L36, L20b–L20e)', ['@kbd', '@kbd-a'], async (s) => {
    await silenceLoop(s, chrome);
    await alertLoops(s);
  });
});

/** One part: today's session preamble, the part's loops, then its coverage file (only on a pass). */
function part(
  id: KeyboardPart,
  title: string,
  tag: string[],
  body: (s: Script) => Promise<void>,
): void {
  test(`${id} ${title}`, { tag }, async ({ page }, info) => {
    test.setTimeout(E2E_TIMEOUTS.partMin * 60_000);
    const s = await keyboardSession(
      page,
      new Set(drainSkip(id, info.project.name)),
      drainElsewhere(id),
    );
    await body(s);
    writeCoverage(info, id, s.h);
  });
}

/**
 * A page with the copy-to-clipboard stub and the fixed clock, and the script over a new harness
 * whose drains treat `done` (the part's `drainSkip` on this engine) as operated.
 */
async function keyboardSession(
  page: Page,
  done: ReadonlySet<string>,
  elsewhere: string | undefined,
): Promise<Script> {
  await page.addInitScript(() => {
    window.__copied = [];
    const writeText = (s: string): Promise<void> => {
      if (localStorage.getItem('e2e.clipboard') === 'deny')
        return Promise.reject(new Error('denied'));
      window.__copied.push(s);
      return Promise.resolve();
    };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  });
  await page.clock.setFixedTime(T);
  const h = keyboardHarness(page, done, elsewhere);
  const s = script(page, h, elsewhere);
  return s;
}

/** The part's sorted sets, under the project's outputDir (emptied by Playwright at run start). */
function writeCoverage(info: TestInfo, id: KeyboardPart, h: KeyboardHarness): void {
  const coverage: PartCoverage = {
    version: 1,
    project: info.project.name,
    part: id,
    collected: [...h.collected()].sort(),
    operated: [...h.operated()].sort(),
    visited: [...h.visited()].sort(),
  };
  const dir = path.join(info.project.outputDir, COVERAGE_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, coverageFileName(info.project.name, id)),
    `${JSON.stringify(coverage, null, 2)}\n`,
  );
}

const EDGE = 'separator "Sidebar width"';
const HEIGHT = 'separator "Height of the boards"';
const boardsEdge = (page: Page) => page.getByRole('separator', { name: 'Height of the boards' });
const sidebarEdge = (page: Page) => page.getByRole('separator', { name: 'Sidebar width' });

/** L1–L19, L21, L20, L22: the shell, the time controls, every page's chrome and the chart frames. */
async function shellLoops(s: Script): Promise<void> {
  const { page, h } = s;
  const { press, type } = h;
  const nav = page.getByRole('navigation', { name: 'Main' });
  const navWidth = async (): Promise<number> => (await nav.boundingBox())?.width ?? 0;

  await test.step('L1 Tab order', async () => {
    await s.goto('/t/demo/boards');
    await page.evaluate(() => {
      localStorage.clear();
    });
    await s.goto('/t/demo/boards');
    const want = [
      'link "Skip to main content"',
      'link "Pulsus Dash home"',
      'button "Switch tenant, current: Demo"',
      'link "Boards"',
      'button "Filter boards"',
      'button "New board or folder"',
      'button "List of boards"',
      'tree "Boards"',
      HEIGHT,
      'link "Service map"',
      'link "PromQL metrics"',
      'link "LogQL logs"',
      'link "TraceQL traces"',
      'link "History"',
      'link "Rules"',
      'link "Silences"',
      'link "Routing"',
      'link "Contact points"',
      'link "Service overview"',
      'link "Admin"',
      'button "Collapse sidebar"',
      'button "Show whole names"',
      EDGE,
      // The inline quick ranges (#282 Part 2a): one tab stop, the group's first preset.
      'radio "15m (Last 15 minutes)"',
      TRIGGER,
      'button "Refresh now"',
      'button "Auto-refresh interval: Off"',
      'button "AA, user menu: Ada Admin"',
      'searchbox "Search boards"',
      'radio "Shared"',
      'button "Deleted boards"',
      'button "New folder"',
      'button "Import dashboards…"',
      'button "New board"',
      'link "Checkout latency"',
    ];
    for (const [i, name] of want.entries()) {
      await press('Tab');
      // The script names only controls with a value or an action; a window splitter is neither.
      if (name === HEIGHT) await expect(boardsEdge(page)).toBeFocused();
      else if (name === EDGE) await expect(sidebarEdge(page)).toBeFocused();
      else expect(await h.focusName(), `Tab ${String(i + 1)}`).toBe(name);
      if (name === TRIGGER) await expect(timeTrigger(page)).toHaveText(/^Last 1 hour/);
    }
  });

  // IA-020 as amended (#282 Part 2a): the inline presets by Tab and the arrow keys.
  await test.step('L1b Quick presets', async () => {
    await s.goto('/t/demo/boards');
    await s.focus('radio "15m (Last 15 minutes)"');
    await press('ArrowRight');
    await press('ArrowRight');
    expect(await h.focusName()).toBe('radio "6h (Last 6 hours)"');
    await press('Space');
    await expect.poll(() => s.search()['from']).toBe('now-6h');
    await expect(timeTrigger(page)).toHaveText(/^Last 6 hours/);
  });

  await test.step('L2 Links', async () => {
    await s.goto('/t/demo/boards?from=now-6h&to=now&refresh=30s');
    const ctx = { from: 'now-6h', to: 'now', refresh: '30s' };
    await s.on('link "Skip to main content"');
    await expect(page.locator('main')).toBeFocused();
    await s.goto('/t/demo/query/promql?from=now-6h&to=now&refresh=30s');
    await s.on('link "Pulsus Dash home"');
    await expect.poll(() => s.path()).toBe('/t/demo/boards');
    for (const [name, path] of [
      ['PromQL metrics', '/t/demo/query/promql'],
      ['LogQL logs', '/t/demo/query/logql'],
      ['TraceQL traces', '/t/demo/query/traceql'],
      ['Service map', '/t/demo/query/traceql/map'],
      ['History', '/t/demo/alerts/history'],
      ['Rules', '/t/demo/alerts/rules'],
      ['Silences', '/t/demo/alerts/silences'],
      ['Routing', '/t/demo/alerts/routing'],
      ['Contact points', '/t/demo/alerts/contact-points'],
      ['Admin', '/t/demo/admin'],
      ['Boards', '/t/demo/boards'],
    ] as const) {
      await s.on(`link "${name}"`);
      await expect.poll(() => s.path()).toBe(path);
      // The logs have a query of their own to begin with.
      expect(s.search()).toMatchObject(ctx);
      await s.ready();
    }
    // The board list, in order: each board then appears first in Recent.
    for (const [i, uid] of ['b-2', 'b-3', 'b-1'].entries()) {
      await s.goto('/t/demo/boards?from=now-6h&to=now&refresh=30s');
      const link = page.getByRole('main').getByRole('link').nth(i);
      const title = await link.textContent();
      const links = page
        .getByRole('link', { name: title ?? '', exact: true })
        .and(page.locator(OUTSIDE_TREE));
      const n = await links.count();
      await s.on(n === 1 ? `link "${title ?? ''}"` : `link "${title ?? ''}" #${String(n)}`);
      await expect.poll(() => s.path()).toBe(`/t/demo/board/${uid}`);
      expect(s.search()).toEqual(ctx);
      await s.ready();
      const recent = nav
        .getByRole('heading', { name: 'Recent' })
        .locator('xpath=following-sibling::ul[1]');
      await expect(recent.getByRole('link').first()).toHaveText(title ?? '');
    }
    // Every link of the Starred and Recent groups (and any page link not yet followed).
    await s.everyLink('/t/demo/boards?from=now-6h&to=now&refresh=30s');
    await s.goto('/t/demo/board/b-1?from=now-6h&to=now&refresh=30s');
    const crumb = page
      .getByRole('navigation', { name: 'Breadcrumb' })
      .getByRole('link', { name: 'Boards' });
    await crumb.waitFor();
    await page.getByRole('button', { name: 'Move or copy this board' }).waitFor();
    await s.on('button "Move or copy this board"');
    await expect(page.getByRole('menu', { name: 'Move or copy this board' })).toBeVisible();
    await press('Escape');
    await s.focus('link "Boards" #2');
    await expect(crumb).toBeFocused();
    await press('Enter');
    await expect.poll(() => s.path()).toBe('/t/demo/boards');
    expect(s.search()).toEqual(ctx);
  });

  await test.step('L3 Sidebar toggle', async () => {
    await s.goto('/t/demo/boards');
    await s.on('button "Collapse sidebar"');
    await expect.poll(navWidth).toBe(56);
    const toggle = page.getByRole('button', { name: 'Expand sidebar' });
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    // The boards beside the rail (#877): Escape clears the filter, then closes them.
    const beside = page.getByRole('dialog', { name: 'Boards', exact: true });
    await s.on('button "Boards"', 'Enter', { back: true });
    await expect(beside.getByRole('searchbox', { name: 'Filter boards' })).toBeFocused();
    await type('over');
    await s.on('button "Clear the filter"');
    await expect(beside.getByRole('searchbox', { name: 'Filter boards' })).toBeFocused();
    await s.on('tree "Boards"', 'ArrowDown');
    await s.on('button "New board or folder"');
    await expect(page.getByRole('menu', { name: 'New board or folder' })).toBeVisible();
    await press('Escape');
    await s.on('link "Boards"');
    await expect(beside).toHaveCount(0);
    await s.on('button "Boards"', 'Enter', { back: true });
    await expect(beside.getByRole('searchbox', { name: 'Filter boards' })).toBeFocused();
    await type('over');
    await press('Escape');
    await press('Escape');
    await expect(beside).toHaveCount(0);
    await s.focus('button "Expand sidebar"');
    await press('Enter');
    await expect.poll(navWidth).toBe(212);
    const again = page.getByRole('button', { name: 'Collapse sidebar' });
    await expect(again).toBeFocused();
    await expect(again).toHaveAttribute('aria-expanded', 'true');
  });

  await test.step('L3b Sidebar width', async () => {
    await s.goto('/t/demo/boards');
    await s.on('button "Show whole names"');
    await expect.poll(navWidth).toBeGreaterThan(212);
    await press('Enter');
    await expect.poll(navWidth).toBe(212);
    await press('Tab');
    await expect(sidebarEdge(page)).toBeFocused();
    await press('ArrowRight');
    await expect.poll(navWidth).toBe(220);
    await press('Enter');
    await expect.poll(navWidth).toBeGreaterThan(220);
    await press('Enter');
    await expect.poll(navWidth).toBe(220);
    await press('ArrowLeft');
    await expect.poll(navWidth).toBe(212);
  });

  await test.step('L3c Height of the boards', async () => {
    await s.goto('/t/demo/boards');
    const height = async (): Promise<number> =>
      (await nav.locator('[data-tree-area]').boundingBox())?.height ?? 0;
    await nav.getByRole('tree').waitFor();
    const usual = await height();
    await s.focus('link "Service map"');
    await press('Shift+Tab');
    await expect(boardsEdge(page)).toBeFocused();
    await press('End');
    await expect.poll(height).toBeGreaterThan(usual + 100);
    const most = await height();
    await press('ArrowUp');
    await expect.poll(height).toBe(most - 8);
    await press('ArrowDown');
    await expect.poll(height).toBe(most);
    await press('Home');
    await expect.poll(height).toBe(84);
    await press('Enter');
    await expect.poll(height).toBe(usual);
  });

  await test.step('L4 Quick ranges', async () => {
    await s.goto('/t/demo/boards');
    for (const [i, [x, label]] of QUICK.entries()) {
      await s.quickRange(i);
      await expect.poll(() => s.search()).toMatchObject({ from: `now-${x}`, to: 'now' });
      await expect(timeTrigger(page)).toBeFocused();
      await expect(timeTrigger(page)).toHaveText(new RegExp(`^${label}`));
    }
  });

  await test.step('L5 Range fields', async () => {
    await s.goto('/t/demo/boards');
    const from = s.dialog().getByRole('textbox', { name: 'From' });
    const to = s.dialog().getByRole('textbox', { name: 'To' });
    for (const [f, t, check] of [
      ['now-2h', 'now', 'ok'],
      ['now-1x', 'now', 'from'],
      ['now', 'now-1h', 'to'],
    ] as const) {
      const before = page.url();
      await s.openPicker();
      await s.replaceText('textbox "From"', f);
      await s.replaceText('textbox "To"', t);
      await s.on('button "Apply"');
      if (check === 'ok') {
        await expect.poll(() => s.search()).toMatchObject({ from: 'now-2h', to: 'now' });
        await expect(s.dialog()).toBeHidden();
        await expect(timeTrigger(page)).toBeFocused();
        continue;
      }
      if (check === 'from') {
        await expect(from).toHaveAttribute('aria-invalid', 'true');
        await expect(from).toBeFocused();
      } else {
        await expect(to).toHaveAttribute('aria-invalid', 'true');
        await expect(to).toHaveAccessibleDescription('To must be later than From');
        await expect(to).toBeFocused();
      }
      expect(page.url()).toBe(before);
      await press('Escape');
      await expect(s.dialog()).toBeHidden();
      await expect(timeTrigger(page)).toBeFocused();
    }
  });

  await test.step('L6 Calendar keys', async () => {
    await s.goto(`/t/demo/boards?${NOV_18}`);
    const heading = s.dialog().getByText(/^[A-Z][a-z]+ \d{4}$/);
    const cell = page.locator(':focus');
    for (const [key, day, month] of [
      ['ArrowRight', '19', 'November 2026'],
      ['ArrowLeft', '18', 'November 2026'],
      ['ArrowDown', '25', 'November 2026'],
      ['ArrowUp', '18', 'November 2026'],
      ['PageDown', '18', 'December 2026'],
      ['PageUp', '18', 'November 2026'],
      ['Shift+PageDown', '18', 'November 2027'],
      ['Shift+PageUp', '18', 'November 2026'],
      ['End', '30', 'November 2026'],
      ['Home', '1', 'November 2026'],
    ] as const) {
      if ((await s.dialog().count()) === 0) await s.openPicker();
      if ((await h.focusName()) !== 'grid "Calendar"') await s.focus('grid "Calendar"');
      await press(key);
      await expect(cell).toHaveText(day);
      await expect(heading).toHaveText(month);
    }
    await press('Escape');
  });

  await test.step('L7 Calendar buttons', async () => {
    await s.goto(`/t/demo/boards?${NOV_18}`);
    await s.openPicker();
    const heading = s.dialog().getByText(/^[A-Z][a-z]+ \d{4}$/);
    await s.focus('grid "Calendar"');
    await s.on('button "Next"', 'Enter', { back: true });
    await expect(heading).toHaveText('December 2026');
    await s.on('button "Previous"', 'Enter', { back: true });
    await press('Enter');
    await expect(heading).toHaveText('October 2026');
    await s.on('button "Next"');
    await expect(heading).toHaveText('November 2026');
    await press('Escape');
  });

  await test.step('L8 Calendar select', async () => {
    await s.goto(`/t/demo/boards?${NOV_18}`);
    await s.openPicker();
    await s.focus('grid "Calendar"');
    await expect(page.locator(':focus')).toHaveText('18');
    await press('Enter');
    // React Aria moves focus to the next day after the first date of a range is chosen.
    await expect(page.locator(':focus')).toHaveText('19');
    await press('Enter');
    await s.on('button "Apply"');
    await expect
      .poll(() => new URL(page.url()).search)
      .toBe(
        `?from=${enc('2026-11-18T00:00:00.000Z')}&to=${enc('2026-11-20T00:00:00.000Z')}&refresh=off`,
      );
    await expect(timeTrigger(page)).toHaveText(/^18 Nov 2026, 00:00:00 – 20 Nov 2026, 00:00:00/);
    expect(await page.evaluate(() => history.length)).toBeGreaterThan(1);
  });

  await test.step('L9 Share', async () => {
    await s.goto('/t/demo/boards?from=now-2h&to=now&refresh=off');
    await s.openPicker();
    await s.on('button "Copy link"');
    await expect(s.dialog().getByRole('status')).toHaveText('Link copied');
    let copied = await page.evaluate(() => window.__copied.at(-1) ?? '');
    expect(copied).toContain(
      `from=${enc('2026-11-19T11:03:00.000Z')}&to=${enc('2026-11-19T13:03:00.000Z')}`,
    );
    await s.on('checkbox "Keep relative"', 'Space');
    await expect(s.dialog().getByRole('checkbox', { name: 'Keep relative' })).toBeChecked();
    await s.on('button "Copy link"');
    await expect.poll(() => page.evaluate(() => window.__copied.length)).toBe(2);
    copied = await page.evaluate(() => window.__copied.at(-1) ?? '');
    expect(copied).toContain('from=now-2h&to=now');
    await press('Escape');
  });

  await test.step('L10 Refresh now', async () => {
    await s.goto('/t/demo/query/promql?from=now-1h&to=now&refresh=off');
    await expect(page.getByText(/^Showing /)).toHaveText(/19 Nov 2026, 12:03:00 – 13:03:00/);
    await page.clock.setFixedTime(T + 60_000);
    await s.on('button "Refresh now"');
    await expect(page.getByText(/^Showing /)).toHaveText(/19 Nov 2026, 12:04:00 – 13:04:00/);
    await page.clock.setFixedTime(T);
  });

  await test.step('L11 Intervals', async () => {
    await s.goto('/t/demo/boards');
    const length = await page.evaluate(() => history.length);
    for (const i of [1, 2, 3, 4, 5, 0]) {
      const id = INTERVALS[i] ?? 'off';
      await s.menuItem(/^button "Auto-refresh interval: /, i);
      await expect.poll(() => s.search()['refresh']).toBe(id);
      const button = page.getByRole('button', {
        name: `Auto-refresh interval: ${INTERVAL_LABEL[id]}`,
      });
      await expect(button).toBeFocused();
      expect(await page.evaluate(() => history.length)).toBe(length);
    }
  });

  await test.step('L12 Themes', async () => {
    await s.goto('/t/demo/boards');
    const html = page.locator('html');
    const stored = () => page.evaluate(() => localStorage.getItem('pulsus-dash.theme'));
    const user = page.getByRole('button', { name: 'AA, user menu: Ada Admin' });
    await s.menuItem('button "AA, user menu: Ada Admin"', 'Dark');
    await expect(html).toHaveAttribute('data-theme', 'dark');
    expect(await stored()).toBe('dark');
    await expect(user).toBeFocused();
    await s.menuItem('button "AA, user menu: Ada Admin"', 'Light');
    await expect(html).toHaveAttribute('data-theme', 'light');
    expect(await stored()).toBe('light');
    await page.emulateMedia({ colorScheme: 'light' });
    await s.menuItem('button "AA, user menu: Ada Admin"', 'System');
    await expect(html).toHaveAttribute('data-theme', 'light');
    expect(await stored()).toBe('system');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(html).toHaveAttribute('data-theme', 'dark');
    await expect(user).toBeFocused();
    await s.menuItem('button "AA, user menu: Ada Admin"', 'Dark');
  });

  await test.step('L12 Motion', async () => {
    await s.goto('/t/demo/boards');
    const html = page.locator('html');
    const stored = () => page.evaluate(() => localStorage.getItem('pulsus-dash.motion'));
    const user = page.getByRole('button', { name: 'AA, user menu: Ada Admin' });
    // The part runs under an emulated reduce: Follow system is reduced, Full and Reduced override.
    await expect(html).toHaveAttribute('data-motion', 'reduced');
    await s.menuItem('button "AA, user menu: Ada Admin"', 'Reduced');
    await expect(html).toHaveAttribute('data-motion', 'reduced');
    expect(await stored()).toBe('reduced');
    await expect(user).toBeFocused();
    await s.menuItem('button "AA, user menu: Ada Admin"', 'Follow system');
    expect(await stored()).toBe('system');
    // Full last: no overlay opens under motion (the script reads overlays without it, above).
    await s.menuItem('button "AA, user menu: Ada Admin"', 'Full');
    await expect(html).toHaveAttribute('data-motion', 'full');
    expect(await stored()).toBe('full');
    await expect(user).toBeFocused();
    // Back to Follow system for the steps after: the next step's goto reloads the page.
    await page.evaluate(() => {
      localStorage.removeItem('pulsus-dash.motion');
    });
  });

  await test.step('L13 About', async () => {
    await s.goto('/t/demo/boards');
    const about = page.getByRole('dialog', { name: 'About Pulsus Dash' });
    const user = page.getByRole('button', { name: 'AA, user menu: Ada Admin' });
    await s.menuItem('button "AA, user menu: Ada Admin"', 'About Pulsus Dash');
    await expect(about).toBeVisible();
    await expect(about).toContainText('Version 0.1.0');
    await s.on('button "Close"');
    await expect(about).toBeHidden();
    await expect(user).toBeFocused();
    await s.menuItem('button "AA, user menu: Ada Admin"', 'About Pulsus Dash');
    await expect(about).toBeVisible();
    await press('Escape');
    await expect(about).toBeHidden();
    await expect(user).toBeFocused();
  });

  await test.step('L13b Change password (#60)', async () => {
    await s.goto('/t/demo/boards');
    const dialog = page.getByRole('dialog', { name: 'Change password' });
    const user = page.getByRole('button', { name: 'AA, user menu: Ada Admin' });
    await s.menuItem('button "AA, user menu: Ada Admin"', 'Change password…');
    await expect(dialog).toBeVisible();
    await s.replaceText('textbox "Current password"', 'not a password');
    await s.replaceText('textbox "New password"', 'one');
    await s.replaceText('textbox "New password again"', 'two');
    await s.on('button "Change password"');
    await expect(dialog).toContainText('The two passwords aren’t the same.');
    await s.on('button "Cancel"');
    await expect(dialog).toBeHidden();
    await expect(user).toBeFocused();
  });

  await test.step('L13c Access tokens (#60)', async () => {
    const user = page.getByRole('button', { name: 'AA, user menu: Ada Admin' });
    const mine = page.getByRole('dialog', { name: 'Access tokens' });
    await s.menuItem('button "AA, user menu: Ada Admin"', 'Access tokens…');
    await expect(mine).toContainText('You have no tokens.');
    await s.on('button "New token…"');
    const form = page.getByRole('dialog', { name: 'New token' });
    await expect(form).toBeVisible();
    await press('Escape');
    await expect(form).toBeHidden();
    await s.on('button "Close"');
    await expect(mine).toBeHidden();
    await expect(user).toBeFocused();
  });

  await test.step('L14 Page links', async () => {
    await s.goto('/t/demo/board/zzz');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Board not found');
    await s.on('link "Back to boards"');
    await expect.poll(() => s.path()).toBe('/t/demo/boards');
    await s.goto('/nope');
    await s.on('link "Back to boards"');
    await expect.poll(() => s.path()).toBe('/t/demo/boards');
    await s.ready();
    await leaves(page, () => s.menuItem('button "AA, user menu: Ada Admin"', 'Sign out'));
    // A new document at the start page (#60); the stub has nobody to sign in.
    await expect
      .poll(() => new URL(page.url()).pathname + new URL(page.url()).search)
      .toBe('/t/demo/boards?from=now-1h&to=now&refresh=off');
  });

  await test.step('L15 Window keys', async () => {
    for (const [key, from, to] of [
      [']', '11:00', '12:00'],
      ['[', '09:00', '10:00'],
      ['-', '09:30', '11:30'],
      ['=', '10:15', '10:45'],
    ] as const) {
      await s.goto(`/t/demo/boards?${AT_10_11}`);
      await s.on('link "Skip to main content"');
      await expect(page.locator('main')).toBeFocused();
      await press(key);
      await expect
        .poll(() => s.search())
        .toMatchObject({
          from: `2026-11-19T${from}:00.000Z`,
          to: `2026-11-19T${to}:00.000Z`,
        });
    }
  });

  await test.step('L16 Clipboard denied', async () => {
    await s.goto('/t/demo/boards');
    await page.evaluate(() => {
      localStorage.setItem('e2e.clipboard', 'deny');
    });
    await s.openPicker();
    await s.on('button "Copy link"');
    await expect(s.dialog().getByRole('status')).toHaveText('Could not copy the link');
    const share = s.dialog().getByRole('textbox', { name: 'Share link' });
    await expect(share).toBeFocused();
    const sel = () =>
      share.evaluate((e) => {
        const i = e as HTMLInputElement;
        return [i.selectionStart, i.selectionEnd, i.value.length];
      });
    const [start, end, len] = await sel();
    expect(start).toBe(0);
    expect(end).toBe(len);
    await press('End');
    await press('ControlOrMeta+A');
    const [s2, e2, l2] = await sel();
    expect([s2, e2]).toEqual([0, l2]);
    await expect(share).toHaveValue(
      `${ORIGIN}/t/demo/boards?from=${enc('2026-11-19T12:03:00.000Z')}&to=${enc('2026-11-19T13:03:00.000Z')}&refresh=off`,
    );
    await page.evaluate(() => {
      localStorage.removeItem('e2e.clipboard');
    });
    await press('Escape');
  });

  await test.step('L17 Session error', async () => {
    await page.evaluate(() => {
      localStorage.setItem('pulsus-dash.stub.failSession', '1');
    });
    await page.goto('/t/demo/boards');
    await expect(
      page.getByRole('heading', { name: 'Pulsus Dash could not load your session' }),
    ).toBeVisible();
    await expect(nav).toHaveCount(0);
    await press('Tab');
    await expect(page.getByRole('button', { name: 'Retry' })).toBeFocused();
    await press('Enter');
    await expect(nav).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('pulsus-dash.stub.failSession'))).toBe(
      '0',
    );
    await expect(page.locator('main')).toBeFocused();
  });

  await test.step('L18 Tenant switch', async () => {
    await s.goto('/t/demo/boards?from=now-6h&to=now&refresh=30s');
    await s.menuItem('button "Switch tenant, current: Demo"', 1);
    await expect.poll(() => s.path()).toBe('/t/sandbox/boards');
    expect(s.search()).toEqual({ from: 'now-6h', to: 'now', refresh: '30s' });
    const trigger = page.getByRole('button', { name: 'Switch tenant, current: Sandbox' });
    await expect(trigger).toBeFocused();
    // Starred and Recent belong to the organisation and user, not the tenant (plan #61 Part C).
    await expect(
      nav
        .getByRole('heading', { name: 'Starred' })
        .locator('xpath=following-sibling::*[1]')
        .getByRole('link')
        .first(),
    ).toHaveText(/Service overview/);
    await expect(nav.getByText('No recent boards')).toHaveCount(0);
    await s.menuItem('button "Switch tenant, current: Sandbox"', 0);
    await expect.poll(() => s.path()).toBe('/t/demo/boards');
    await expect(page.getByRole('button', { name: 'Switch tenant, current: Demo' })).toBeFocused();
  });

  await test.step('L19 Star', async () => {
    await s.goto('/t/demo/board/b-2');
    const star = page.getByRole('button', { name: 'Star board' });
    await expect(star).toBeEnabled();
    await s.on('button "Star board"');
    await expect(star).toHaveAttribute('aria-pressed', 'true');
    await expect(nav.getByRole('link', { name: 'Checkout latency' }).first()).toBeVisible();
    await expect(
      nav.getByRole('heading', { name: 'Starred' }).locator('xpath=following-sibling::ul[1]'),
    ).toContainText('Checkout latency');
    // The new Starred link and the other board links work from here (each opens a board).
    const boardTitles = ['Service overview', 'Checkout latency', 'Edge gateway'];
    await s.everyLink('/t/demo/board/b-2', (k) =>
      boardTitles.some((t) => k.startsWith(`link "${t}`)),
    );
    await s.goto('/t/demo/board/b-2');
    await s.on('button "Star board"');
    await expect(star).toHaveAttribute('aria-pressed', 'false');
  });

  await test.step('L21 Sign out rejected', async () => {
    await s.goto('/t/demo/boards');
    // The stub's test hook rejects the next two sign-out calls; the third succeeds.
    await page.evaluate(() => {
      localStorage.setItem('pulsus-dash.stub.failSignOut', '2');
    });
    const alert = page.getByRole('alert');
    const retry = alert.getByRole('button', { name: 'Retry' });
    const user = page.getByRole('button', { name: 'AA, user menu: Ada Admin' });
    await s.menuItem('button "AA, user menu: Ada Admin"', 'Sign out');
    await expect(alert).toHaveText(/Could not sign out\. You are still signed in\./);
    await expect(retry).toBeFocused();
    // The session is kept: still in the shell, on the same page.
    expect(s.path()).toBe('/t/demo/boards');
    await expect(nav).toBeVisible();
    await expect(user).toBeVisible();
    await s.on('button "Dismiss"', 'Enter', { back: true });
    await expect(alert).toBeHidden();
    await expect(user).toBeFocused();
    await s.menuItem('button "AA, user menu: Ada Admin"', 'Sign out');
    await expect(retry).toBeFocused();
    expect(s.path()).toBe('/t/demo/boards');
    await expect(nav).toBeVisible();
    await leaves(page, () => s.on('button "Retry"'));
    await expect(alert).toBeHidden();
    await s.ready();
    expect(await page.evaluate(() => localStorage.getItem('pulsus-dash.stub.failSignOut'))).toBe(
      '0',
    );
    const covered = [...h.operated()];
    expect(covered).toContain('/t/:tenant/boards + none › button "Retry"');
    expect(covered).toContain('/t/:tenant/boards + none › button "Dismiss"');
  });

  await test.step('L20 Every page: header and sidebar controls and their overlays', async () => {
    for (const url of [
      '/t/demo/boards',
      '/t/demo/board/b-1',
      '/t/demo/query/promql',
      '/t/demo/query/logql',
      '/t/demo/admin',
      '/t/demo/alerts/rules',
      '/t/demo/alerts/rules/new',
      '/t/demo/alerts/contact-points',
      '/t/demo/alerts/contact-points/new',
      '/t/demo/dev/gallery',
    ]) {
      await chrome(s, url);
    }
  });

  await test.step('L22 Chart frames: the crosshair slider of every chart', async () => {
    await s.goto(GALLERY_URL);
    await expect(page.locator('[data-chart-frame][data-frame-ready="true"]')).toHaveCount(
      GALLERY_IDS.length,
    );
    const MIN = 60_000;
    const lineStep = Math.floor((GALLERY_TO - GALLERY_FROM) / 1_440);
    // Title, last sample or bucket start, the second one, and the rows at a sample.
    const charts: [string, number, number, number][] = [
      ['Request rate, 1 series', GALLERY_FROM + 1_439 * lineStep, GALLERY_FROM + lineStep, 1],
      [
        'Request latency, 50 series × 1 440 points',
        GALLERY_FROM + 1_439 * lineStep,
        GALLERY_FROM + lineStep,
        50,
      ],
      [
        'Queue depth with gaps, 3 series',
        GALLERY_FROM + 1_439 * lineStep,
        GALLERY_FROM + lineStep,
        3,
      ],
      ['Pod memory, 600 series', GALLERY_FROM + 59 * MIN, GALLERY_FROM + MIN, 500],
      ['Request latency distribution', GALLERY_FROM + 59 * MIN, GALLERY_FROM + MIN, 12],
      ['Log volume by level', GALLERY_FROM + 59 * MIN, GALLERY_FROM + MIN, 5],
      // #64 Part B: the line chart with threshold lines (the stat sparkline has no crosshair).
      [
        'Request latency with an SLO threshold',
        GALLERY_FROM + 1_439 * lineStep,
        GALLERY_FROM + lineStep,
        3,
      ],
      // #97: values over [−MAX, MAX].
      [
        'Values near the largest finite number',
        GALLERY_FROM + 1_439 * lineStep,
        GALLERY_FROM + lineStep,
        1,
      ],
      // #64 Part C: the line chart with event markers.
      [
        'Request rate with deploy and change markers',
        GALLERY_FROM + 1_439 * lineStep,
        GALLERY_FROM + lineStep,
        1,
      ],
    ];
    for (const [title, last, second, n] of charts) {
      const name = `Crosshair: ${title}`;
      const slider = page.getByRole('slider', { name, exact: true });
      const tip = page
        .locator('[data-chart-frame]', { has: slider })
        .locator('[data-chart-tooltip]');
      await s.focus(`slider "${name}"`, { max: 60 });
      await press('End');
      await expect(slider).toHaveAttribute('aria-valuenow', String(last));
      await expect(tip).toBeVisible();
      await expect(tip.locator('[data-row]').first()).toBeVisible();
      await press('ArrowLeft');
      await press('Home');
      await press('ArrowRight');
      await expect(slider).toHaveAttribute('aria-valuenow', String(second));
      await press('ArrowDown');
      if (n > 1)
        await expect(slider).toHaveAttribute('aria-valuetext', new RegExp(`2 of ${String(n)}$`));
      await press('Escape');
      await expect(tip).toBeHidden();
      await expect(slider).toHaveAttribute('aria-valuetext', 'Use the arrow keys to read values');
    }
    // #173 Part 3a (ADR-0029), #175: each bar chart's and pie's one tab stop is its mirror listbox; the arrows,
    // Home and End move the focus bar, and the active option follows.
    const lists = page.getByRole('listbox');
    await expect(lists).toHaveCount(8);
    for (const name of await lists.evaluateAll((els) =>
      els.map((e) => e.getAttribute('aria-label') ?? ''),
    )) {
      const list = page.getByRole('listbox', { name, exact: true });
      await s.focus(`listbox "${name}"`, { max: 80 });
      await expect(list).toHaveAttribute('aria-activedescendant', /-0$/);
      await press('End');
      const n = await list.getByRole('option').count();
      await expect(list).toHaveAttribute('aria-activedescendant', new RegExp(`-${String(n - 1)}$`));
      await press('Home');
      await expect(list).toHaveAttribute('aria-activedescendant', /-0$/);
      await press('Escape');
    }
  });
}

/** `act` ends in a new document, so nothing of the old one is left (#60). */
async function leaves(page: Page, act: () => Promise<void>): Promise<void> {
  await page.evaluate(() => {
    document.documentElement.dataset['old'] = '';
  });
  await act();
  await expect(page.locator('html[data-shell-ready="true"]:not([data-old])')).toBeAttached();
}

/** L20b–L20e, in K9 after the silences: the rules, the contact points, the routing and the history. */
async function alertLoops(s: Script): Promise<void> {
  const { page, h } = s;
  const { press } = h;

  // #528: the Rules room and the rule editor, every control of each (Save on the empty draft fills
  // the error summary, whose buttons are drained too).
  await test.step('L20b Alerts: the Rules room and the rule editor', async () => {
    await s.drain('rules', () => s.goto('/t/demo/alerts/rules'));
    await s.drain('new rule', () => s.goto('/t/demo/alerts/rules/new'));
  });

  // #763: create, replace a secret and delete without a pointer, with the focus of §4.2 and §4.5;
  // then every control of the list, the new editor and a saved contact point.
  await test.step('L20c Alerts: contact points', async () => {
    const { type } = h;
    const card = page.getByRole('group', { name: /^Slack/ });
    await s.goto('/t/demo/alerts/contact-points');
    await s.on('link "Add contact point"');
    await expect.poll(() => s.path()).toBe('/t/demo/alerts/contact-points/new');
    await s.ready();
    await s.focus('textbox "Name"');
    await type('Keyboard');
    await s.on(/^button "Slack/);
    // The new card's first field has the focus.
    await expect(card.getByLabel('Webhook URL', { exact: true })).toBeFocused();
    await press('Control+s');
    await expect(page.getByRole('alert')).toBeFocused();
    await s.on(/^button "Slack, Webhook URL/);
    await expect(card.getByLabel('Webhook URL', { exact: true })).toBeFocused();
    await type('https://hooks.example.test/one');
    await press('Control+s');
    await expect(page.getByText('v1', { exact: true })).toBeVisible();
    await s.on('button "Replace Webhook URL"');
    await expect(card.getByLabel('Webhook URL', { exact: true })).toBeFocused();
    await type('https://hooks.example.test/two');
    await press('Control+s');
    await expect(page.getByText('v2', { exact: true })).toBeVisible();
    await s.on('button "Delete"');
    await expect(page.getByRole('dialog', { name: 'Delete Keyboard?' })).toBeVisible();
    await s.on('button "Delete contact point"');
    await expect.poll(() => s.path()).toBe('/t/demo/alerts/contact-points');
    await s.drain('contact points', () => s.goto('/t/demo/alerts/contact-points'));
    await s.drain('new contact point', () => s.goto('/t/demo/alerts/contact-points/new'));
    await s.drain('contact point', () => s.goto('/t/demo/alerts/contact-points/ops-webhook'));
  });

  // #764: add, reorder and delete a route without a pointer; then every control.
  await test.step('L20d Alerts: routing', async () => {
    const { type } = h;
    const panel = page.locator('[data-panel]');
    const route = (n: number, what: string) =>
      page.getByRole('button', { name: `Route ${String(n)}: ${what}`, exact: true });
    await s.goto('/t/demo/alerts/routing');
    for (const [i, team] of ['one', 'two'].entries()) {
      await s.on('button "Add route"');
      await expect(panel.getByRole('combobox', { name: 'Label 1' })).toBeFocused();
      await type('team');
      await press('Tab');
      await press('Tab');
      await expect(panel.getByRole('combobox', { name: 'Value 1' })).toBeFocused();
      await type(team);
      await s.on('button "Save route"');
      await expect(page.getByText(`Saved as v${String(i + 1)}`)).toBeVisible();
      await expect(route(i + 1, `team is ${team}`)).toBeFocused();
    }
    await s.on('button "Actions for route 2"');
    await press('ArrowDown');
    await press('ArrowDown');
    await press('Enter');
    await expect(page.getByText('Now 1 of 2')).toBeVisible();
    await s.on('button "Save order"');
    await expect(route(1, 'team is two')).toBeVisible();
    // Escape puts a change back, and the focus on its route.
    await s.on('button "Actions for route 1"');
    await press('End');
    await press('Enter');
    await expect(panel).toBeFocused();
    await press('Escape');
    await expect(route(1, 'team is two')).toBeFocused();
    await s.on('button "Actions for route 1"');
    await press('End');
    await press('Enter');
    await s.on('button "Delete route"');
    await expect(route(1, 'team is one')).toBeFocused();
    await s.drain('routing', () => s.goto('/t/demo/alerts/routing'));
  });

  // #792: the list is one stop; the arrows move in it, Enter opens; then every control.
  await test.step('L20e Alerts: history', async () => {
    const url = '/t/demo/alerts/history?from=now-6h&to=now&refresh=off';
    const row = (n: number) => page.locator('[data-event]').nth(n);
    await s.goto(url);
    await expect(row(0)).toBeVisible();
    await press('/');
    await expect(page.getByRole('searchbox', { name: 'Search alerts' })).toBeFocused();
    while (!(await row(0).evaluate((e) => e === document.activeElement))) await press('Tab');
    await press('ArrowDown');
    await expect(row(1)).toBeFocused();
    await press('End');
    await expect(row(9)).toBeFocused();
    await press('Home');
    await expect(row(0)).toBeFocused();
    // Right to the row's Silence and its Share, and back (#794).
    await press('ArrowRight');
    await expect(row(0).getByRole('button', { name: /^Silence / })).toBeFocused();
    await press('ArrowRight');
    await press('Enter');
    await expect(row(0).getByRole('status')).toHaveText('Link copied');
    await press('ArrowLeft');
    await press('ArrowLeft');
    await expect(row(0)).toBeFocused();
    await press('Enter');
    await expect.poll(() => s.path()).toMatch(/^\/t\/demo\/alerts\/history\/error-rate\//);
    const event = s.path();
    await expect(page.getByRole('button', { name: 'Acknowledge' })).toBeVisible();
    await s.on('button "Back to the list"');
    await expect(row(0)).toBeFocused();
    await s.drain('alert history', () => s.goto(url));
    // The comparison is named by what is chosen: once more with the other one.
    await s.on('button "Label"');
    await s.on('button "is Comparison"');
    await expect(page.getByRole('listbox', { name: 'Comparison' })).toBeVisible();
    await press('End');
    await press('Enter');
    await s.on('button "is not Comparison"');
    await expect(page.getByRole('listbox', { name: 'Comparison' })).toBeVisible();
    await press('Escape');
    // Its page, part 2: the ack keeps the focus while its button changes.
    const range = '?from=now-1h&to=now&refresh=off';
    await s.goto(event + range);
    await s.on('button "Acknowledge"');
    await expect(page.getByRole('button', { name: 'Undo' })).toBeFocused();
    await s.drain('alert event', () => s.goto(event + range));
  });
}

/** Operates every sidebar and header control on `url`, including each overlay's controls. */
async function chrome(s: Script, url: string): Promise<void> {
  const { page, h } = s;
  const { press } = h;
  await s.goto(url);
  await s.on('link "Skip to main content"');
  await expect(page.locator('main')).toBeFocused();

  // Every link: sidebar, breadcrumb and page body, each from this page.
  await s.everyLink(url);
  await s.goto(url);

  const star = page.getByRole('button', { name: 'Star board' });
  if ((await star.count()) > 0) {
    await expect(star).toBeEnabled();
    await s.on('button "Star board"');
    await press('Enter');
  }

  // The boards in the menu (#877): the tree's own keys, its button, and the two dialogs of "+".
  await s.focus('tree "Boards"');
  await press('ArrowDown');
  await s.on('button "List of boards"');
  await press('Enter');
  await s.on('button "Filter boards"');
  await s.focus('searchbox "Filter boards"');
  await press('Escape');
  await s.focus('button "Filter boards"');
  for (const [i, name] of ['New board', 'New folder'].entries()) {
    await s.menuItem('button "New board or folder"', i);
    await expect(page.getByRole('dialog', { name })).toBeVisible();
    await s.on('textbox "Name"', 'End');
    await s.on('button "Create"');
    await s.on('button "Cancel"');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  }
  await s.menuItem('button "New board or folder"', 2);
  await expect(page.getByRole('dialog', { name: 'Import dashboards' })).toBeVisible();
  await s.on('button "Cancel"');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // Sidebar toggle. Collapsed: the org-initial tenant badge (named apart from the expanded
  // button). Item 0 is the current tenant, so choosing it does not navigate.
  await s.on('button "Collapse sidebar"');
  await s.menuItem('button "D, switch tenant, current: Demo"', 0);
  await s.on('button "Expand sidebar"');

  // Tenant menu: Demo (current), then Sandbox and back.
  await s.menuItem('button "Switch tenant, current: Demo"', 0);
  await s.menuItem('button "Switch tenant, current: Demo"', 1);
  await expect.poll(() => s.path()).toBe('/t/sandbox/boards');
  await s.goto(url);

  // Time range dialog: every quick range, the fields, calendar, Apply and share.
  for (let i = 0; i < 11; i++) await s.quickRange(i);
  await s.openPicker();
  await s.replaceText('textbox "From"', 'now-3h');
  await s.replaceText('textbox "To"', 'now');
  await s.on('button "Previous"');
  await s.on('button "Next"');
  await s.focus('grid "Calendar"');
  await press('ArrowRight');
  // The session's zone (#294): UTC, then the browser's again.
  await s.on(/^button ".+ Time zone"$/);
  await press('Home');
  await press('ArrowDown');
  await press('Enter');
  await s.on(/^button "UTC Time zone"$/);
  await press('Home');
  await press('Enter');
  // Share controls exist only on pages with a view URL pattern (not on the dev gallery).
  if ((await s.dialog().getByRole('checkbox', { name: 'Keep relative' }).count()) > 0) {
    await s.on('checkbox "Keep relative"', 'Space');
    await s.on('button "Copy link"');
  }
  await s.on('button "Apply"');
  await expect(s.dialog()).toBeHidden();
  await s.on('button "Refresh now"');

  // Auto-refresh interval: every value, ending at Off.
  for (const i of [1, 2, 3, 4, 5, 0]) await s.menuItem(/^button "Auto-refresh interval: /, i);

  // User menu: themes, About (Close), Sign out and back (L12 Motion operates the motion items).
  for (const name of ['Light', 'System', 'Dark']) {
    await s.menuItem('button "AA, user menu: Ada Admin"', name);
  }
  await s.menuItem('button "AA, user menu: Ada Admin"', 'About Pulsus Dash');
  await s.on('button "Close"');
  await leaves(page, () => s.menuItem('button "AA, user menu: Ada Admin"', 'Sign out everywhere'));
  await expect.poll(() => s.path()).toBe('/t/demo/boards');
  await s.ready();
}

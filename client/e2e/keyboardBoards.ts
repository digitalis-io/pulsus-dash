/**
 * Keyboard loops L23–L31 and L34–L36 (plan #61 Part B, Appendix B-A §A.5; Part C, Appendix C-A §A.3;
 * plan #67 §5.3): the board list and its dialogs, the board log panels, the board in View and Edit mode, the panel tools, Share, the layout buttons, the panel editor dialog
 * and its selects, the guard and the conflict dialog. Each loop asserts its behaviours, then drains its
 * states. The keyboard parts (keyboard.spec.ts, #130) call them; coverage is checked over all parts.
 */
import { expect, test } from '@playwright/test';
import { enc, ORIGIN } from './helpers.ts';
import { inspectorSheet } from './keyboardInspector.ts';
import { STUB_BUCKETS } from './keyboardParts.ts';
import type { Script } from './keyboardScript.ts';
import { variablesEditor } from './keyboardVariables.ts';

const EDGE = 'Edge gateway, eu-west-1: p99 latency by pod and region after the last deploy';
const B1_PANELS = ['Request rate', 'Error ratio', 'Errors', 'Request latency'];
const B3_PANELS = ['Edge p99', 'Edge errors', 'Pods'];
/** b-3's panels whose variables the URL does not set: no request, so no Explore link (plan #64). */
const UNSET_VARIABLES = new Set(['Edge p99', 'Pods']);

/** The board loops L23–L31, L34 and L35 (#192), one function per step (#130: the keyboard parts call them). */
export function boardSteps(s: Script) {
  const { page, h } = s;
  const { press, type } = h;
  // Plan #61 Part B, Appendix B-A §A.5: the board list, the board in View and Edit, and their
  // overlays. Each loop asserts its behaviours, then the drains operate whatever is left.
  const backToList = async (): Promise<void> => {
    await s.on('link "Boards"');
    await expect.poll(() => s.path()).toBe('/t/demo/boards');
  };
  const table = page.getByRole('table', { name: 'Boards in Shared' });
  const rowTitles = async (): Promise<string[]> =>
    (await table.getByRole('rowgroup').last().getByRole('row').all()).length === 0
      ? []
      : table.getByRole('rowgroup').last().getByRole('link').allTextContents();
  const status = page.getByRole('status', { name: 'Save status' });
  const panelCount = page.locator('[data-panel]');
  // The panel editor dialog (#90): a modal; Escape closes it.
  const editor = page.getByRole('dialog', { name: 'Edit panel' });
  const closeEditor = async (): Promise<void> => {
    await press('Escape');
    await expect(editor).toBeHidden();
  };
  // A panel queries only while on screen (T07-012): scroll it in, so its Explore link can appear.
  const showPanel = async (title: string): Promise<void> => {
    const panelEl = page
      .locator('[data-panel]')
      .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });
    await expect(async () => {
      await panelEl.scrollIntoViewIfNeeded({ timeout: 1_000 });
    }).toPass();
  };
  /** The panel titled `title`. */
  const panelNamed = (title: string) =>
    page
      .locator('[data-panel]')
      .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });
  /** The panel has its answer (or its message), and a chart has drawn: its controls are all there. */
  const settledPanel = async (title: string): Promise<void> => {
    const p = panelNamed(title);
    // The Edit grid may still replace its fallback's panels: retry on a fresh element.
    await expect(async () => {
      await p.scrollIntoViewIfNeeded({ timeout: 1_000 });
    }).toPass();
    await expect(p).not.toHaveAttribute('data-panel-state', 'loading');
    if ((await p.getAttribute('data-panel-state')) === 'frame') {
      await p.locator('[data-chart-frame][data-frame-ready="true"]').waitFor();
    }
  };
  const gridOf = (title: string) =>
    page
      .locator('[data-panel]')
      .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) })
      .getAttribute('data-grid');

  // Plan #61 Part C, Appendix C-A §A.3: sections, variable chips and filters.
  const section = (title: string) =>
    page.locator('[data-section]').filter({
      has: page
        .getByRole('heading', { level: 2 })
        .getByRole('button', { name: title, exact: true }),
    });

  // #64 Part B: the editor on b-1's Request rate, which has thresholds (B.9).
  const thresholdsEditor = async (): Promise<void> => {
    await s.goto('/t/demo/board/b-1');
    await s.on('button "Edit board"');
    await expect(page.locator('.react-grid-item')).toHaveCount(4);
    await s.menuItem('button "Panel menu: Request rate"', 0);
    await expect(editor).toBeVisible();
    await expect(editor.getByRole('textbox', { name: 'Value', exact: true })).toHaveCount(2);
  };

  /**
   * Opens the colours of each of the twelve bucket series from its swatch (`n`: the copy's, ` #2`) and closes
   * them (#888). A drain enters the state twice for each overlay it opens, 36 times over in K2.
   */
  const swatches = async (o: { colours?: boolean; n?: string } = {}): Promise<void> => {
    for (const le of STUB_BUCKETS) {
      const name = `Colour of stub_bucket{le="${le}"}`;
      await s.reach('swatches', `button "${name}"${o.n ?? ''}`);
      await press('Enter');
      const picker = page.getByRole('dialog', { name, exact: true });
      await expect(picker.getByRole('radio').first()).toBeVisible();
      if (o.colours === true) {
        // The arrows choose, all the way round; then Automatic, and Undo back to the start.
        for (let i = 0; i < 8; i++) await press('ArrowRight');
        await s.on('button "Automatic"');
        await s.on('button "Undo"');
      }
      await press('Escape');
      await expect(picker).toBeHidden();
    }
  };

  return {
    async boardList(): Promise<void> {
      await test.step('L23 Board list', async () => {
        await s.goto('/t/demo/boards');
        let before = await s.linkKeys();
        await s.on('button "New board"');
        const nb = page.getByRole('dialog', { name: 'New board' });
        await expect(nb).toBeVisible();
        await s.replaceText('textbox "Name"', 'Keyboard board');
        await s.on('button "Create"');
        await expect.poll(() => s.path()).toBe('/t/demo/board/b-4');
        await s.ready();
        await expect(page.getByRole('button', { name: 'Save' })).toBeVisible();
        await s.on('button "Done"');
        await s.shellAfter(before, async () => {
          await expect.poll(() => s.path()).toBe('/t/demo/board/b-4');
        });
        before = await s.linkKeys();
        await backToList();
        await s.shellAfter(before, backToList);
        await s.on('button "New board"');
        await expect(nb).toBeVisible();
        await s.on('button "Cancel"');
        await expect(nb).toBeHidden();

        const rename = page.getByRole('dialog', { name: 'Rename board' });
        const del = page.getByRole('dialog', { name: 'Delete board?' });
        // On a board page reached from a renamed link: the renamed Starred and Recent links are new
        // keys on the board route too; operate each (each opens a board), then back to the list.
        const renamedOnBoard = async (): Promise<void> => {
          for (let guard = 0; guard < 20; guard++) {
            const key = (await s.linkKeys()).find((k) => /^link ".* 2"(?: #\d+)?$/.test(k));
            if (key === undefined) break;
            const state = await h.state();
            await s.on(key);
            expect([...h.operated()]).toContain(`${state} › ${key}`);
            await s.ready();
          }
          if (s.path() !== '/t/demo/boards') await backToList();
        };
        for (const title of await rowTitles()) {
          await s.menuItem(`button "Actions for ${title}"`, 'Open in new tab');
          // The Delete item of the menu under the title it has before the rename.
          await s.menuItem(`button "Actions for ${title}"`, 'Delete…');
          await expect(del).toBeVisible();
          await s.on('button "Cancel"');
          await expect(del).toBeHidden();
          before = await s.linkKeys();
          await s.menuItem(`button "Actions for ${title}"`, 'Rename');
          await expect(rename).toBeVisible();
          await s.focus('textbox "Name"');
          await press('End');
          await type(' 2');
          await s.on('button "Save"');
          await expect(rename).toBeHidden();
          await expect.poll(rowTitles).toContain(`${title} 2`);
          await s.shellAfter(before, renamedOnBoard);
          await s.menuItem(`button "Actions for ${title} 2"`, 'Rename');
          await expect(rename).toBeVisible();
          await s.on('button "Cancel"');
          await s.menuItem(`button "Actions for ${title} 2"`, 'Delete…');
          await expect(del).toBeVisible();
          await s.on('button "Cancel"');
          await expect(del).toBeHidden();
        }
        for (const title of await rowTitles()) {
          await s.menuItem(`button "Actions for ${title}"`, 'Open in new tab');
          await s.menuItem(`button "Actions for ${title}"`, 'Delete…');
          await s.on('button "Delete"');
          await expect.poll(rowTitles).not.toContain(title);
        }
        await expect(page.getByRole('main').getByText('No boards yet')).toBeVisible();
        // The menu's own "New board" is in the tree (#879), which is one stop: only the page's counts.
        await s.on('button "New board"');
        await expect(nb).toBeVisible();
        await s.on('button "Cancel"');
        await expect(nb).toBeHidden();

        // Move and Make a copy (#877), each from the boards as they were. Starred and Recent mark a personal
        // board, in links that are new here and on the board's page.
        const marked = async (): Promise<void> => {
          for (let guard = 0; guard < 20; guard++) {
            const key = (await s.linkKeys()).find((k) => /^link ".+ Personal"(?: #\d+)?$/.test(k));
            if (key === undefined) break;
            await s.on(key);
            await s.ready();
          }
          await backToList();
        };
        for (const title of ['Service overview', 'Checkout latency', EDGE]) {
          await s.goto('/t/demo/boards');
          before = await s.linkKeys();
          await s.menuItem(`button "Actions for ${title}"`, 'Move to…');
          await s.on('tree "Move to"', 'End');
          await s.on('button "Move"');
          await expect.poll(rowTitles).not.toContain(title);
          await s.on('button "Undo"');
          await expect.poll(rowTitles).toContain(title);
          await s.menuItem(`button "Actions for ${title}"`, 'Move to…');
          await s.on('tree "Move to"', 'End');
          await s.on('button "Move"');
          await expect.poll(rowTitles).not.toContain(title);
          await s.shellAfter(before, marked);
          await s.goto('/t/demo/boards');
          await s.menuItem(`button "Actions for ${title}"`, 'Make a copy…');
          await s.on('button "Make a copy"');
          await expect(
            page.getByRole('heading', { level: 1, name: `${title} (copy)` }),
          ).toBeVisible();
          await s.on(`link "${title} (copy)"`);
        }

        await s.drain('list', () => s.goto('/t/demo/boards'));
        await s.drain('New board', async () => {
          await s.goto('/t/demo/boards');
          await s.on('button "New board"');
        });
        for (const title of ['Service overview', 'Checkout latency', EDGE]) {
          for (const name of ['Rename', 'Move to…', 'Make a copy…', 'Delete…'] as const) {
            await s.drain(`${name} ${title}`, async () => {
              await s.goto('/t/demo/boards');
              await s.menuItem(`button "Actions for ${title}"`, name);
            });
          }
          await s.drain(`Actions ${title}`, async () => {
            await s.goto('/t/demo/boards');
            await s.on(`button "Actions for ${title}"`);
          });
        }
      });
    },
    /**
     * L36 (#877 part 3): three folders, the innermost with b-1 in it. The rows of folders and their menus, the
     * way to a folder, the steps in a board's header with "…", and the header's own menu.
     */
    async folders(): Promise<void> {
      await test.step('L36 Folders', async () => {
        const seed = (value: string | null): Promise<void> =>
          page.evaluate((v) => {
            if (v === null) localStorage.removeItem('pulsus-dash.stub.folders');
            else localStorage.setItem('pulsus-dash.stub.folders', v);
          }, value);
        await s.goto('/t/demo/boards');
        await seed(
          JSON.stringify({
            folders: [
              { uid: 'infra', title: 'Infrastructure', parent: 'root' },
              { uid: 'kafka', title: 'Kafka', parent: 'infra' },
              { uid: 'prod', title: 'Production', parent: 'kafka' },
            ],
            boards: { 'b-1': 'prod' },
          }),
        );
        const inside = (name: string) => page.getByRole('table', { name: `Boards in ${name}` });
        await s.goto('/t/demo/boards');
        await inside('Shared').waitFor();
        // Down by the rows, up by the path.
        await s.on('link "Infrastructure"');
        await expect(inside('Infrastructure')).toBeVisible();
        await s.on('link "Kafka"');
        await expect(inside('Kafka')).toBeVisible();
        await s.on('link "Production"');
        await expect(inside('Production')).toBeVisible();
        for (const name of ['Kafka', 'Infrastructure', 'Shared']) {
          await s.on(`link "${name}"`);
          await expect(inside(name)).toBeVisible();
        }

        const url = '/t/demo/board/b-1';
        const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' });
        const onBoard = async (): Promise<void> => {
          await s.goto(url);
          await page.getByRole('button', { name: 'Move or copy this board' }).waitFor();
        };
        for (const name of ['Infrastructure', 'Production']) {
          await onBoard();
          await expect(crumbs.getByRole('link')).toHaveText([
            'Boards',
            'Infrastructure',
            'Production',
          ]);
          await s.on(`link "${name}"`);
          await expect(inside(name)).toBeVisible();
        }
        await onBoard();
        await s.on('button "More folders"');
        await expect(page.getByRole('menuitem')).toHaveText(['Kafka']);
        await press('Enter');
        await expect(inside('Kafka')).toBeVisible();
        // In a narrow window every step is in "…".
        const size = page.viewportSize();
        await page.setViewportSize({ width: 800, height: 800 });
        for (const [name, table] of [
          ['Boards', 'Shared'],
          ['Infrastructure', 'Infrastructure'],
          ['Kafka', 'Kafka'],
          ['Production', 'Production'],
        ] as const) {
          await onBoard();
          await s.menuItem('button "More folders"', name);
          await expect(inside(table)).toBeVisible();
        }
        if (size !== null) await page.setViewportSize(size);

        // Move from the header, Undo, and the way to Personal.
        await onBoard();
        await s.menuItem('button "Move or copy this board"', 'Move to…');
        await s.on('button "Cancel"');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        const moved = async (): Promise<void> => {
          await onBoard();
          await s.menuItem('button "Move or copy this board"', 'Move to…');
          await s.on('tree "Move to"', 'End');
          await s.on('button "Move"');
          await expect(crumbs.getByRole('link')).toHaveText(['Boards', 'Personal']);
        };
        await moved();
        await s.on('button "Undo"', 'Enter', { back: true });
        await expect(crumbs.getByRole('link')).toHaveText([
          'Boards',
          'Infrastructure',
          'Production',
        ]);
        await moved();
        await s.on('link "Personal"');
        await expect(inside('Personal')).toBeVisible();

        await s.drain('Move or copy this board', async () => {
          await onBoard();
          await s.on('button "Move or copy this board"');
        });
        for (const [name, at] of [
          ['Infrastructure', ''],
          ['Kafka', '?folder=infra'],
          ['Production', '?folder=kafka'],
        ] as const)
          await s.drain(`Actions ${name}`, async () => {
            await s.goto(`/t/demo/boards${at}`);
            await s.on(`button "Actions for ${name}"`);
          });
        await s.drain('a folder', () => s.goto('/t/demo/boards?folder=kafka'));
        await seed(null);
      });
    },
    /** L34 (plan #67 §5.3), in K3 between L23 and L24 as in the single test. */
    async logPanels(): Promise<void> {
      // L34 (plan #67 §5.3): the stream panels' order options, Wrap lines and `Log lines` region, in
      // every state they show in: the board (and a copy of the panel), full screen and the editor's
      // preview. Before L24, whose drains cannot reach an order option that is not the group's tab stop.
      await test.step('L34 Board log panels', async () => {
        const rowsOf = (title: string) =>
          page.getByRole('list', { name: `Log lines: ${title}` }).locator('[data-log-row]');
        /** The minimap's buttons and Display › Minimap of `n` (T26-004, T26-010): Space toggles
         *  the item and keeps the menu open, Enter toggles it back and closes it. */
        const minimapControls = async (n: string): Promise<void> => {
          await s.on(`button "Display"${n}`);
          await expect(page.getByRole('menu', { name: 'Display' })).toBeVisible();
          await s.on('menuitemcheckbox "Minimap"', 'Space');
          await press('Enter');
          await expect(page.getByRole('menu', { name: 'Display' })).toBeHidden();
          await s.on(`button "Next error"${n}`);
          await s.on(`button "Previous error"${n}`);
        };
        /** Show › Patterns of `n` (#376, T26-040): the toggle group (arrows move, Space selects),
         *  then Baseline and Sort (Home, ArrowDown to the last option, Enter: the default baseline;
         *  A–Z, then Care again), then Lines. Only one list is in Patterns at a time, so Baseline and
         *  Sort have no `#n`. The stub's panels have a line filter: the body is the interim note.
         *  In the panel editor (`editor`) the log display's own Show (`#2`) is operated with the
         *  arrows only, so the draft keeps Lines. */
        const patternControls = async (title: string, n: string, editor = false): Promise<void> => {
          await s.on(`radio "Lines"${n}`, 'Space');
          await press('ArrowRight');
          await press('Space');
          const pickIn = async (trigger: string, listbox: string, downs: number): Promise<void> => {
            await s.on(trigger);
            await expect(page.getByRole('listbox', { name: listbox })).toBeVisible();
            await press('Home');
            for (let k = 0; k < downs; k++) await press('ArrowDown');
            await press('Enter');
            await expect(page.getByRole('listbox', { name: listbox })).toBeHidden();
          };
          await pickIn('button "7 days earlier Baseline"', 'Baseline', 2);
          await pickIn('button "Care Sort"', 'Sort', 2);
          await pickIn('button "A–Z Sort"', 'Sort', 0);
          await s.on(`radio "Patterns"${n}`, 'ArrowLeft');
          await press('Space');
          await expect(rowsOf(title).first()).toBeVisible();
          if (editor) {
            await s.on('radio "Lines" #2', 'ArrowRight');
            await press('ArrowLeft');
          }
        };
        /** The order options (one tab stop; arrows move, Space selects) and Wrap lines of `n`. */
        const streamControls = async (title: string, n = '', editor = false): Promise<void> => {
          await expect(rowsOf(title).first()).toBeVisible();
          await s.focus(`radio "Newest first"${n}`, { max: 160 });
          await press('Space');
          await press('ArrowRight');
          await press('Space');
          // A new order is a new run: the list remounts, its group's tab stop is found again by Tab.
          // The list is virtualised (a short preview mounts fewer rows): its first row is the check.
          await expect(rowsOf(title).first()).toBeVisible();
          await s.focus(`radio "Newest first"${n}`, { max: 160 });
          await press('Space');
          await expect(rowsOf(title).first()).toBeVisible();
          await s.on(`checkbox "Wrap lines"${n}`, 'Space');
          await press('Space');
          await patternControls(title, n, editor);
          await minimapControls(n);
          await s.focus(`region "Log lines: ${title}"`, { max: 160 });
        };
        for (const [uid, title] of [
          ['b-1', 'Errors'],
          ['b-3', 'Edge errors'],
        ] as const) {
          const url = `/t/demo/board/${uid}`;
          // The board's and the editor's keys are one state for both boards (and the copy's `#2`):
          // b-3 adds only its own full screen dialogs.
          const first = uid === 'b-1';
          if (first) {
            await s.goto(url);
            await showPanel(title);
            await streamControls(title);
          }

          await s.goto(url);
          await showPanel(title);
          await s.on(`button "Full screen: ${title}"`);
          const full = page.getByRole('dialog', { name: title });
          await expect(full).toBeVisible();
          await streamControls(title);
          await s.on('button "Close"');
          await expect(full).toBeHidden();

          if (first) {
            await s.goto(url);
            await s.on('button "Edit board"');
            await showPanel(title);
            await s.menuItem(`button "Panel menu: ${title}"`, 0);
            await expect(editor).toBeVisible();
            await streamControls(title, '', true);
            await closeEditor();
          }

          // A copy: a second stream panel on the board (its controls are `#2`), and its full screen.
          const copy = `${title} (copy)`;
          await s.goto(url);
          await showPanel(title);
          await s.menuItem(`button "Panel menu: ${title}"`, 1);
          await expect(page.getByRole('heading', { level: 3, name: copy })).toBeVisible();
          // Duplicate enters Edit: wait for the lazy Edit grid's panels (as L24's copy drain).
          await expect(
            page
              .locator('.react-grid-item')
              .filter({ has: page.getByRole('heading', { level: 3, name: copy }) }),
          ).toHaveCount(1);
          await showPanel(copy);
          if (first) await streamControls(copy, ' #2');
          await s.on(`button "Full screen: ${copy}"`);
          const copyFull = page.getByRole('dialog', { name: copy });
          await expect(copyFull).toBeVisible();
          await streamControls(copy);
          await s.on('button "Close"');
          await expect(copyFull).toBeHidden();
        }
      });
    },
    /**
     * L35 (T25, #192): the Inspector by keyboard on b-1, opened from the stat's inspect button
     * (`keyboardInspector.ts`). Edit query opens the panel editor; the Explore pivot opens the
     * panel's query in Explore.
     */
    async inspector(): Promise<void> {
      await test.step('L35 Inspector', async () => {
        const url = '/t/demo/board/b-1';
        const heading = page.locator('[data-inspector]').getByRole('heading', { level: 2 });
        await inspectorSheet(s, {
          open: async () => {
            await s.goto(url);
            await settledPanel('Error ratio');
            await s.on('button "Inspect Error ratio"');
            await expect(heading).toHaveText('Error ratio');
            await expect(heading).toBeFocused();
          },
          opener: page.getByRole('button', { name: 'Inspect Error ratio' }),
          query:
            'sum(rate(http_requests_total{code=~"5.."}[5m])) / sum(rate(http_requests_total[5m]))',
          frame: panelNamed('Error ratio').locator('[data-chart-frame]'),
          afterEdit: async () => {
            await expect(editor).toBeVisible();
            await closeEditor();
          },
          explore: async () => {
            await s.on('link "Query"');
            await expect.poll(() => s.path()).toBe('/t/demo/query/promql');
            expect(s.search()['vis']).toBe('stat');
          },
        });
      });
    },
    /**
     * L24 on `uid`: the shell links, each panel's tools, the board's View drain and each panel's
     * full screen and menu drains. `o` runs a share of it (b-1 is split between K3 and K6): only the
     * panels `titles` and their drains, with or without the shell links and the View drain.
     */
    async viewTools(
      uid: 'b-1' | 'b-3',
      o: { titles?: readonly string[]; shell?: boolean; view?: boolean } = {},
    ): Promise<void> {
      const titles = o.titles ?? (uid === 'b-1' ? B1_PANELS : B3_PANELS);
      const name = o.titles === undefined ? uid : `${uid} ${titles.join(', ')}`;
      await test.step(`L24 View tools: ${name}`, async () => {
        const url = `/t/demo/board/${uid}`;
        // Request latency's tools are 47 tab stops from the top of b-1 since the log panel's Filter
        // lines field (#366), past `focus`'s 45; Firefox did not reach them by the way back either.
        // Reach every panel's tools as L34 reaches the log panels.
        const far = { max: 160 };
        await s.goto(url);
        if (o.shell ?? true) await s.shellAfter(await s.linkKeys(), () => s.goto(url));
        for (const title of titles) {
          await s.goto(url);
          // Open in Query waits for the panel's answer (plan #64 §3.5): a disabled button until then.
          const linked = !UNSET_VARIABLES.has(title);
          if (linked) {
            await showPanel(title);
            await expect(page.getByRole('link', { name: `Open in Query: ${title}` })).toBeVisible();
            await s.on(`link "Open in Query: ${title}"`, 'Enter', far);
            await expect.poll(() => s.path()).toMatch(/^\/t\/demo\/query\/(promql|logql)$/);
            expect(s.search()['q']).toBeTruthy();
            // The histogram panel's query in Explore: the stub's buckets are its rows, drawn as a
            // heatmap by auto-vis (the other panels' rows are Explore's, L32).
            if (title === 'Request latency') {
              await s.focus('radio "Auto (Heatmap)"');
              await press('Space');
              for (const le of STUB_BUCKETS) {
                const esc = le.replace(/[.+]/g, (c) => `\\${c}`);
                await s.on(new RegExp(`^button "stub_bucket\\{le="${esc}"\\}"$`));
                // T25-016: the row's Select toggle selects its bucket series on the page.
                await s.on(new RegExp(`^button "Select stub_bucket\\{le="${esc}"\\}"$`));
                await expect(
                  page.getByRole('button', { name: `Select stub_bucket{le="${le}"}` }),
                ).toHaveAttribute('aria-pressed', 'true');
              }
            }
          } else {
            await expect(
              page.getByRole('button', { name: `Open in Query: ${title}` }),
            ).toBeDisabled();
          }
          await s.goto(url);
          const full = page.getByRole('button', { name: `Full screen: ${title}` });
          await s.on(`button "Full screen: ${title}"`, 'Enter', far);
          const d = page.getByRole('dialog', { name: title });
          await expect(d).toBeVisible();
          if ((await d.getByRole('slider').count()) > 0) {
            await s.focus(`slider "Crosshair: ${title}"`);
            await press('End');
            await press('Escape');
          }
          await s.on('button "Close"');
          await expect(d).toBeHidden();
          await expect(full).toBeFocused();
          // The panel menu (plan #64 §3.7): Edit panel, Duplicate, Remove, Open in Query (skipped by
          // the arrow keys while disabled) and Copy query.
          if (linked) {
            await showPanel(title);
            await expect(page.getByRole('link', { name: `Open in Query: ${title}` })).toBeVisible();
          }
          const copyAt = linked ? 4 : 3;
          await s.menuItem(`button "Panel menu: ${title}"`, copyAt, far);
          await expect.poll(() => page.evaluate(() => window.__copied.at(-1) ?? '')).not.toBe('');
          if (linked) {
            await s.menuItem(`button "Panel menu: ${title}"`, 3, far);
            await expect.poll(() => s.path()).toMatch(/^\/t\/demo\/query\/(promql|logql)$/);
            await s.goto(url);
            await showPanel(title);
            await expect(page.getByRole('link', { name: `Open in Query: ${title}` })).toBeVisible();
          }
          await s.menuItem(`button "Panel menu: ${title}"`, 1, far);
          await expect(
            page.getByRole('heading', { level: 3, name: `${title} (copy)` }),
          ).toBeVisible();
          await expect(page.getByRole('button', { name: 'Save' })).toBeVisible();
          // The copy is a panel of its own: its controls are operated once (the harness does not
          // traverse a copy of the copy).
          await s.drain(
            `${uid} copy of ${title}`,
            async () => {
              await s.goto(url);
              await s.menuItem(`button "Panel menu: ${title}"`, 1, far);
              await expect(
                page.getByRole('heading', { level: 3, name: `${title} (copy)` }),
              ).toBeVisible();
              // Duplicate enters Edit: the lazy Edit grid replaces the View grid's panels, and only
              // its panels have Move or resize. Wait for it, or a drain round that starts on the
              // fallback finds the copy's Edit tools missing and ends with them uncollected.
              await expect(
                page.locator('.react-grid-item').filter({
                  has: page.getByRole('heading', { level: 3, name: `${title} (copy)` }),
                }),
              ).toHaveCount(1);
              await settledPanel(`${title} (copy)`);
            },
            0,
            panelNamed(`${title} (copy)`),
          );
          await s.goto(url);
          await s.menuItem(`button "Panel menu: ${title}"`, 2, far);
          await expect(page.getByRole('button', { name: 'Add panel', exact: true })).toBeFocused();
          await expect(
            page.getByRole('heading', { level: 3, name: title, exact: true }),
          ).toHaveCount(0);
          await s.goto(url);
          await s.menuItem(`button "Panel menu: ${title}"`, 0, far);
          await expect(editor).toBeVisible();
          // The preview's crosshair (#90), named after the panel: End sets it, Escape clears it.
          await editor.locator('[data-preview-host] > *').first().waitFor();
          const crosshair = editor.getByRole('slider', {
            name: `Crosshair: ${title}`,
            exact: true,
          });
          if ((await crosshair.count()) > 0) {
            // A line panel's Style section (#411) adds about 60 tab stops, and a Fill opacity
            // slider, to the dialog.
            await s.focus(`slider "Crosshair: ${title}"`, { max: 90 });
            await press('End');
            await press('Escape');
            await expect(editor).toBeVisible();
          }
          await closeEditor();
          await expect(page.getByRole('button', { name: `Panel menu: ${title}` })).toBeFocused();
        }
        // #90: Add panel opens the modal editor, which a drain replays from its entry state. The View
        // drain starts in View, so Edit board and Add panel are operated here, from Edit: the View
        // drain then stays in View, and the Edit drains of L26 (entered in Edit) take the rest.
        if (o.view ?? true) {
          await s.goto(url);
          await s.on('button "Edit board"');
          await s.on('button "Add panel"');
          await closeEditor();
          await s.drain(`${uid} view`, () => s.goto(url));
        }
        for (const title of titles) {
          await s.drain(`${uid} full screen ${title}`, async () => {
            await s.goto(url);
            await s.on(`button "Full screen: ${title}"`, 'Enter', far);
          });
          await s.drain(`${uid} panel menu ${title}`, async () => {
            await s.goto(url);
            await s.on(`button "Panel menu: ${title}"`, 'Enter', far);
          });
        }
      });
    },
    async viewToolsB2(): Promise<void> {
      await test.step('L24 View tools: b-2', async () => {
        await s.goto('/t/demo/board/b-2');
        await s.shellAfter(await s.linkKeys(), () => s.goto('/t/demo/board/b-2'));
        await s.drain('b-2 view', () => s.goto('/t/demo/board/b-2'));
      });
    },
    async toolbar(): Promise<void> {
      await test.step('L25 Toolbar', async () => {
        const url = '/t/demo/board/b-1?from=now-1h&to=now&refresh=off';
        await s.goto(url);
        await s.on('button "Share"');
        const share = page.getByRole('dialog', { name: 'Share board' });
        await expect(share).toBeVisible();
        await s.on('checkbox "Keep relative"', 'Space');
        await s.on('checkbox "Keep relative"', 'Space');
        await s.on('button "Copy link"');
        const copied = await page.evaluate(() => window.__copied.at(-1) ?? '');
        expect(copied).toContain(
          `${ORIGIN}/t/demo/board/b-1?from=${enc('2026-11-19T12:03:00.000Z')}`,
        );
        await press('Escape');
        await expect(share).toBeHidden();
        await s.on('button "Edit board"');
        await expect(page.getByRole('button', { name: 'Save' })).toBeVisible();
        await press('Shift+E');
        await expect(page.getByRole('button', { name: 'Edit board' })).toBeVisible();
        await press('Shift+E');
        await expect(page.getByRole('button', { name: 'Save' })).toBeVisible();
        await s.drain('share', async () => {
          await s.goto(url);
          await s.on('button "Share"');
        });
      });
    },
    async editLayout(): Promise<void> {
      await test.step('L26 Edit layout', async () => {
        const url = '/t/demo/board/b-3';
        await s.goto(url);
        await s.on('button "Edit board"');
        await s.focus('button "Move or resize: Pods"', { max: 160 });
        for (let i = 0; i < 6; i++) await press('ArrowRight');
        for (let i = 0; i < 2; i++) await press('Shift+ArrowDown');
        expect(await gridOf('Pods')).toBe('6,8,6,10');
        await s.on('button "Add panel"');
        await expect(editor).toBeVisible();
        await closeEditor();
        await expect(
          page.getByRole('button', { name: 'Panel menu: Untitled panel' }),
        ).toBeFocused();
        await expect(panelCount).toHaveCount(4);
        for (const title of ['Edge p99', 'Edge errors', 'Untitled panel']) {
          await s.focus(`button "Move or resize: ${title}"`, { max: 160 });
          for (const key of [
            'ArrowRight',
            'ArrowLeft',
            'ArrowDown',
            'ArrowUp',
            'Shift+ArrowRight',
            'Shift+ArrowLeft',
            'Shift+ArrowDown',
            'Shift+ArrowUp',
          ]) {
            await press(key);
          }
        }
        await s.on('checkbox "Save current time range"', 'Space');
        await press('Space');
        // #294: on and off again, so the saved board is unchanged.
        await s.on('checkbox "Save refresh and time zone"', 'Space');
        await press('Space');
        await press('ControlOrMeta+S');
        await expect(status).toHaveText('Saved');
        await s.on('button "Add panel"');
        await closeEditor();
        await s.focus('button "Save"', { max: 160 });
        const state = await h.state();
        await press('Enter');
        await expect(status).toHaveText('Saved');
        expect([...h.operated()]).toContain(`${state} › button "Save"`);
        expect(state).toBe('/t/:tenant/board/:uid + none');
        await s.on('button "Add panel"');
        await closeEditor();
        await s.on('button "Discard"');
        await expect(page.getByRole('button', { name: 'Edit board' })).toBeVisible();
        await expect(panelCount).toHaveCount(5);
        await s.on('button "Edit board"');
        await s.on('button "Done"');
        await expect(page.getByRole('button', { name: 'Edit board' })).toBeVisible();

        // The Variables dialog (#300) edits a copy that a replay from here does not hold: K5 (L30)
        // operates it, scripted. Here it opens and closes, so the edit drains below do not enter
        // it.
        await s.goto('/t/demo/board/b-1');
        await s.on('button "Edit board"');
        await s.on('button "Variables"');
        await expect(page.getByRole('dialog', { name: 'Board variables' })).toBeVisible();
        await press('Escape');
        await expect(page.getByRole('dialog', { name: 'Board variables' })).toBeHidden();
        for (const uid of ['b-1', 'b-2', 'b-3']) {
          const u = `/t/demo/board/${uid}`;
          const edit = async (): Promise<void> => {
            await s.goto(u);
            await s.on('button "Edit board"');
          };
          await s.drain(`${uid} edit`, edit);
          // The dialog's controls.
          await s.drain(`${uid} edit, added`, async () => {
            await edit();
            await s.on('button "Add panel"');
          });
          // The new panel's tools, behind the closed dialog.
          await s.drain(`${uid} edit, added, closed`, async () => {
            await edit();
            await s.on('button "Add panel"');
            await closeEditor();
          });
          if (uid !== 'b-2') {
            await s.drain(`${uid} edit, editor`, async () => {
              await edit();
              await s.menuItem(/^button "Panel menu: /, 0);
            });
          }
        }
        // Three new panels at once (the L26 sequence saves between adds): their tools are `#2`, `#3`.
        await s.drain('b-3 edit, three added', async () => {
          await s.goto('/t/demo/board/b-3');
          await s.on('button "Edit board"');
          for (let i = 0; i < 3; i++) {
            await s.on('button "Add panel"');
            await closeEditor();
            if (i < 2) {
              await press('ControlOrMeta+S');
              await expect(status).toHaveText('Saved');
            }
          }
        });
      });
    },
    async editor(): Promise<void> {
      await test.step('L27 Editor', async () => {
        // The variables set, so Edge p99 runs and its preview has a chart (plan #64 §4.5).
        const url = '/t/demo/board/b-3?var-env=prod&var-region=eu';
        const openEditor = async (): Promise<void> => {
          await s.goto(url);
          await s.on('button "Edit board"');
          await s.menuItem('button "Panel menu: Edge p99"', 0);
          await expect(editor).toBeVisible();
        };
        // With its variables set, Edge p99 runs: its link, its crosshair and its menu's Open in Query.
        await s.goto(url);
        await expect(page.getByRole('link', { name: 'Open in Query: Edge p99' })).toBeVisible();
        await s.on('link "Open in Query: Edge p99"');
        await expect.poll(() => s.path()).toBe('/t/demo/query/promql');
        await s.goto(url);
        await s.focus('slider "Crosshair: Edge p99"');
        await press('End');
        await press('Escape');
        await expect(page.getByRole('link', { name: 'Open in Query: Edge p99' })).toBeVisible();
        await s.menuItem('button "Panel menu: Edge p99"', 3);
        await expect.poll(() => s.path()).toBe('/t/demo/query/promql');
        await openEditor();
        await s.focus('slider "Crosshair: Edge p99"');
        await press('End');
        await press('Escape');
        await expect(editor).toBeVisible();
        await s.replaceText('textbox "Title"', 'Edge p99 by region');
        await expect(editor.locator('[data-preview-title]')).toHaveText('Edge p99 by region');
        for (const option of ['LogQL', 'PromQL']) {
          await s.on(/^button "\w+ Query language"$/);
          await expect(page.getByRole('listbox')).toBeVisible();
          await press('Home');
          const steps = option === 'PromQL' ? 0 : 1;
          for (let k = 0; k < steps; k++) await press('ArrowDown');
          await press('Enter');
          await expect(
            page.getByRole('button', { name: `${option} Query language` }),
          ).toBeVisible();
        }
        // The preview's crosshair: End sets it, Escape clears it (the dialog stays open).
        await s.focus('slider "Crosshair: Edge p99 by region"');
        await press('End');
        await press('Escape');
        await expect(editor).toBeVisible();
        // The Query field (plan #64 §3.8, T09-004): the picker, the PromQL editor and its Run keys,
        // Run query, and Esc from the editor to Run query. The picker types the metric names (typed
        // identifiers would open the completion list, which Explore's loop covers).
        /** Picks the picker's option `i` (0-based), as Explore's loop does (L32). */
        const pick = async (i: number): Promise<void> => {
          // The list opens on focus; Escape closes it, ArrowDown reopens it on its first option.
          await s.focus('combobox "Metric"');
          await press('Escape');
          for (let k = 0; k <= i; k++) await press('ArrowDown');
          await press('Enter');
          await expect(
            editor.getByText('Press Shift+Enter or Run query to update the preview.'),
          ).toBeVisible();
        };
        for (let i = 0; i < 5; i++) await pick(i);
        await s.focus('textbox "Query"');
        await press('Shift+Enter');
        await expect(editor.getByText('Press Shift+Enter or Run query')).toHaveCount(0);
        await pick(0);
        await s.on('button "Run query"');
        await expect(editor.getByText('Press Shift+Enter or Run query')).toHaveCount(0);
        await s.focus('textbox "Query"');
        await press('Escape');
        await expect(editor.getByRole('button', { name: 'Run query' })).toBeFocused();
        await expect(editor).toBeVisible();
        // Bar chart follows Stat (#173 Part 3b); Histogram (#208), Pie (#175) and State timeline
        // (#170) follow it, then Map (#234 Part 3); Table (#414), Bar gauge (#415), Gauge and Bullet
        // (#431) precede Logs.
        const kinds = [
          'Auto',
          'Line',
          'Bars',
          'Heatmap',
          'Stat',
          'Bar chart',
          'Histogram',
          'Pie',
          'State timeline',
          'Map',
          'Table',
          'Bar gauge',
          'Gauge',
          'Bullet',
          'Logs',
        ];
        // Auto reads "Auto (<vis>)" once the panel has a result (plan #64 §3.8).
        for (const [i, kind] of kinds.entries()) {
          await s.on(/^button "\w+( chart| gauge| timeline)?( \(\w+\))? Visualisation"$/);
          // By name: a bar chart's preview and panel add their mirror listboxes.
          await expect(page.getByRole('listbox', { name: 'Visualisation' })).toBeVisible();
          await press('Home');
          for (let k = 0; k < i; k++) await press('ArrowDown');
          await press('Enter');
          await expect(
            page.getByRole('button', { name: new RegExp(`^${kind}( \\(\\w+\\))? Visualisation$`) }),
          ).toBeVisible();
        }
        // The last trigger name is operated too: open it and close it.
        await s.on('button "Logs Visualisation"');
        await press('Escape');
        await s.on('button "Done"');
        await expect(editor).toBeHidden();
        await expect(
          page.getByRole('button', { name: 'Panel menu: Edge p99 by region' }),
        ).toBeFocused();
        await expect(
          page.getByRole('heading', { level: 3, name: 'Edge p99 by region' }),
        ).toBeVisible();
        await s.menuItem('button "Panel menu: Edge errors"', 0);
        await s.on('button "Remove panel"');
        await expect(page.getByRole('button', { name: 'Add panel', exact: true })).toBeFocused();
        await expect(panelCount).toHaveCount(2);

        // The Auto option names the auto vis of the panel's result, or none without one (plan #64
        // §3.8): a heatmap panel's and a LogQL panel's.
        for (const title of ['Request latency', 'Errors']) {
          await s.goto('/t/demo/board/b-1');
          await s.on('button "Edit board"');
          await showPanel(title);
          await s.menuItem(`button "Panel menu: ${title}"`, 0);
          await expect(editor).toBeVisible();
          if (title === 'Request latency') {
            await editor.locator('[data-chart-frame][data-frame-ready="true"]').waitFor();
          }
          await s.on(/^button "\w+ Visualisation"$/);
          await expect(page.getByRole('listbox')).toBeVisible();
          await press('Home');
          await press('Enter');
          await expect(
            editor.getByRole('button', { name: /^Auto( \(\w+\))? Visualisation$/ }),
          ).toBeVisible();
          // The trigger is named by the option now: open it and close it.
          await s.on(/^button "Auto( \(\w+\))? Visualisation"$/);
          await expect(page.getByRole('listbox')).toBeVisible();
          await press('Escape');
        }

        // Esc in the editor moves to Run query; a second Esc closes the dialog.
        await openEditor();
        await s.focus('textbox "Query"');
        await press('Escape');
        await expect(editor.getByRole('button', { name: 'Run query' })).toBeFocused();
        await press('Escape');
        await expect(editor).toBeHidden();

        // The renamed panel's tools are new keys.
        const renamed = async (): Promise<void> => {
          await openEditor();
          await s.replaceText('textbox "Title"', 'Edge p99 by region');
          await closeEditor();
        };
        const renamedFull = async (): Promise<void> => {
          await renamed();
          await s.on('button "Full screen: Edge p99 by region"');
        };
        await renamed();
        await swatches();
        await s.on('button "Full screen: Edge p99 by region"');
        await swatches();
        // Its button is operated now, so the panel's drain would not go in.
        await s.drain('b-3 renamed panel full screen', renamedFull);
        await s.drain('b-3 renamed panel', renamed);
        // The renamed panel's menu has a Duplicate too: its copy's controls, once.
        const copied = async (): Promise<void> => {
          await renamed();
          await s.menuItem('button "Panel menu: Edge p99 by region"', 1);
          await expect(
            page.getByRole('heading', { level: 3, name: 'Edge p99 by region (copy)' }),
          ).toBeVisible();
        };
        await copied();
        await swatches({ n: ' #2' });
        await s.on('button "Full screen: Edge p99 by region (copy)"', 'Enter', { max: 160 });
        await swatches();
        await s.drain('b-3 copy full screen', async () => {
          await copied();
          await s.on('button "Full screen: Edge p99 by region (copy)"', 'Enter', { max: 160 });
        });
        await s.drain(
          'b-3 copy of the renamed panel',
          copied,
          0,
          panelNamed('Edge p99 by region (copy)'),
        );
        for (const which of ['Query language', 'Visualisation']) {
          await s.drain(`${which} list box`, async () => {
            await openEditor();
            await s.on(new RegExp(`^button "\\w+( \\(\\w+\\))? ${which}"$`));
            await expect(page.getByRole('listbox')).toBeVisible();
          });
        }
        // The Worse when and Legend list boxes.
        for (const which of ['Worse when', 'Legend']) {
          await s.drain(`${which} list box`, async () => {
            await thresholdsEditor();
            await s.on(new RegExp(`^button ".+ ${which}"$`));
            await expect(page.getByRole('listbox')).toBeVisible();
          });
        }
      });
    },
    /**
     * L27's legend colours (#888), in K6, the part with the most room: the table that a small preview's Legend
     * table opens, then every swatch of a line chart of twelve series and its colours, in the
     * editor and on the board.
     */
    async legendColours(): Promise<void> {
      await test.step('L27 Legend colours', async () => {
        await s.drain('b-1 preview legend table', async () => {
          await thresholdsEditor();
          await s.on('button "Legend table"');
          await expect(page.getByRole('dialog', { name: /^Legend\. / })).toBeVisible();
        });
        await s.goto('/t/demo/board/b-1');
        await s.on('button "Edit board"');
        await showPanel('Request latency');
        await s.menuItem('button "Panel menu: Request latency"', 0);
        await expect(editor).toBeVisible();
        await s.on(/^button "\w+( \(\w+\))? Visualisation"$/);
        await expect(page.getByRole('listbox', { name: 'Visualisation' })).toBeVisible();
        await press('Home');
        await press('ArrowDown');
        await press('Enter');
        await expect(editor.getByRole('button', { name: 'Line Visualisation' })).toBeVisible();
        await swatches({ colours: true });
        await closeEditor();
        await showPanel('Request latency');
        await swatches();
      });
    },
    async guardAndConflict(): Promise<void> {
      await test.step('L28 Guard and conflict', async () => {
        const url = '/t/demo/board/b-3';
        const guard = page.getByRole('dialog', { name: 'Discard unsaved changes?' });
        const dirty = async (): Promise<void> => {
          await s.goto(url);
          await s.on('button "Edit board"');
          await s.on('button "Add panel"');
          await closeEditor();
          await expect(panelCount).toHaveCount(4);
        };
        await dirty();
        await s.on('link "Boards"', 'Enter', { back: true });
        await expect(guard).toBeVisible();
        await s.on('button "Keep editing"');
        await expect(guard).toBeHidden();
        expect(s.path()).toBe('/t/demo/board/b-3');
        await expect(panelCount).toHaveCount(4);
        await s.on('link "Boards"', 'Enter', { back: true });
        await expect(guard).toBeVisible();
        await s.on('button "Discard changes"');
        await expect.poll(() => s.path()).toBe('/t/demo/boards');

        const conflict = page.getByRole('dialog', { name: 'This board was changed' });
        const conflicted = async (): Promise<void> => {
          await s.goto(url);
          await page.evaluate(() => {
            localStorage.setItem('pulsus-dash.stub.conflictSave', '1');
          });
          await s.on('button "Edit board"');
          await s.on('button "Add panel"');
          await expect(panelCount).toHaveCount(4);
          await press('ControlOrMeta+S');
          await expect(conflict).toBeVisible();
        };
        await conflicted();
        await expect(conflict).toContainText('Someone saved version 2 after you opened it.');
        await s.on('button "Save mine as a new version"');
        await expect(editor.getByRole('status', { name: 'Save status' })).toHaveText('Saved');
        await closeEditor();
        await expect(panelCount).toHaveCount(4);
        await expect(page.getByRole('button', { name: 'Save' })).toBeDisabled();
        await conflicted();
        await s.on('button "Discard mine and load theirs"');
        await expect(editor).toBeHidden();
        await expect(panelCount).toHaveCount(3);
        await expect(page.getByRole('button', { name: 'Save' })).toBeDisabled();

        await s.drain('guard', async () => {
          await dirty();
          await s.on('link "Boards"', 'Enter', { back: true });
          await expect(guard).toBeVisible();
        });
        await s.drain('conflict', conflicted);
        await page.evaluate(() => {
          localStorage.removeItem('pulsus-dash.stub.conflictSave');
        });
      });
    },
    async sections(): Promise<void> {
      await test.step('L29 Sections', async () => {
        const url = '/t/demo/board/b-1';
        await s.goto(url);
        await s.shellAfter(await s.linkKeys(), () => s.goto(url));
        const latency = page.getByRole('button', { name: 'Latency', exact: true });
        await s.on('button "Latency"');
        await expect(latency).toHaveAttribute('aria-expanded', 'false');
        await expect(page.getByRole('heading', { level: 3, name: 'Request latency' })).toHaveCount(
          0,
        );
        await expect(section('Latency').getByText('1 panel')).toBeVisible();
        await expect.poll(() => s.search()['collapse']).toBe('s-1');
        await press('Enter');
        await expect(latency).toHaveAttribute('aria-expanded', 'true');
        await expect.poll(() => s.search()['collapse']).toBeUndefined();

        await s.on('button "Edit board"');
        await expect(page.getByRole('button', { name: 'Save' })).toBeVisible();
        await s.on('button "Add section"');
        await expect(
          page.getByRole('button', { name: 'Untitled section', exact: true }),
        ).toBeVisible();
        await expect(page.getByRole('textbox', { name: 'Section 2 title' })).toBeVisible();
        await s.replaceText('textbox "Section 2 title"', 'Keyboard section');
        await expect(
          page.getByRole('button', { name: 'Keyboard section', exact: true }),
        ).toBeVisible();
        await s.on('button "Add panel to Keyboard section"');
        await expect(editor).toBeVisible();
        await expect(editor.getByRole('textbox', { name: 'Title' })).toHaveValue('');
        await closeEditor();
        await expect(
          page.getByRole('button', { name: 'Panel menu: Untitled panel' }),
        ).toBeFocused();
        // After the close: `section()` finds the section by its heading button, which the modal hides.
        await expect(section('Keyboard section').locator('[data-panel]')).toHaveCount(1);
        const kb = page.getByRole('button', { name: 'Keyboard section', exact: true });
        await s.on('button "Keyboard section"');
        await expect(kb).toHaveAttribute('aria-expanded', 'false');
        await press('Enter');
        await expect(kb).toHaveAttribute('aria-expanded', 'true');
        await s.focus('textbox "Section 1 title"');
        await press('End');
        await s.on('button "Add panel to Latency"');
        await expect(editor).toBeVisible();
        await closeEditor();
        await expect(section('Latency').locator('[data-panel]')).toHaveCount(2);
        await s.on('button "Remove section Keyboard section"');
        await expect(section('Keyboard section')).toHaveCount(0);
        await press('ControlOrMeta+S');
        await expect(status).toHaveText('Saved');
        await s.drain('b-1 edit sections', async () => {
          await s.goto(url);
          await s.on('button "Edit board"');
          await s.on('button "Add section"');
        });
        // Done from a clean Edit state: no guard opens (L28 covers the guard).
        await s.goto(url);
        await s.on('button "Edit board"');
        await expect(page.getByRole('button', { name: 'Save' })).toBeVisible();
        await s.on('button "Done"');
        await expect(page.getByRole('button', { name: 'Edit board' })).toBeVisible();
      });
    },
    async variables(): Promise<void> {
      await test.step('L30 Variables', async () => {
        const url = '/t/demo/board/b-3';
        await s.goto(url);
        await s.shellAfter(await s.linkKeys(), () => s.goto(url));
        await s.on('button "Variable region: not set"');
        const region = page.getByRole('dialog', { name: 'Variable region' });
        await expect(region).toBeVisible();
        await s.replaceText('textbox "Value"', 'eu-west-1');
        await s.on('button "Apply"');
        await expect(region).toBeHidden();
        await expect.poll(() => s.search()['var-region']).toBe('eu-west-1');
        await expect(
          page.getByRole('button', { name: 'Variable region: eu-west-1' }),
        ).toBeFocused();
        await press('Enter');
        await expect(region).toBeVisible();
        await s.on('button "Clear"');
        await expect(page.getByRole('button', { name: 'Variable region: not set' })).toBeVisible();

        const env = page.getByRole('dialog', { name: 'Variable env' });
        const search = page.url();
        await s.on('button "Variable env: not set"');
        await expect(env).toBeVisible();
        await press('Escape');
        await expect(env).toBeHidden();
        expect(page.url()).toBe(search);
        await expect(page.getByRole('button', { name: 'Variable env: not set' })).toBeFocused();
        await press('Enter');
        await expect(env).toBeVisible();
        await s.replaceText('textbox "Value"', 'prod');
        await s.on('button "Apply"');
        await expect(page.getByRole('button', { name: 'Variable env: prod' })).toBeVisible();
        await s.on('button "Variable env: prod"');
        await s.on('button "Apply"');
        await expect(env).toBeHidden();
        await s.drain('b-3 variable dialog', async () => {
          await s.goto(url);
          await s.on('button "Variable region: not set"');
        });
        await variablesEditor(s, url);
      });
    },
    async filters(): Promise<void> {
      await test.step('L31 Filters', async () => {
        const url = '/t/demo/board/b-1';
        await s.goto(url);
        await s.on('button "Filter"');
        const add = page.getByRole('dialog', { name: 'Add filter' });
        await expect(add).toBeVisible();
        await s.replaceText('textbox "Label"', '9x');
        await s.replaceText('textbox "Value"', 'checkout');
        await s.on('button "Add"');
        await expect(add.getByText(/^Use a label name: /)).toBeVisible();
        await expect(add).toBeVisible();
        await s.replaceText('textbox "Label"', 'service');
        await s.on('button "Add"');
        await expect(add).toBeHidden();
        const chip = page.getByRole('button', { name: 'Filter service: checkout' });
        await expect(chip).toBeVisible();
        await expect.poll(() => s.search()['f']).toBe('service=checkout');
        await s.on('button "Filter service: checkout"');
        const edit = page.getByRole('dialog', { name: 'Filter service' });
        await expect(edit).toBeVisible();
        await s.replaceText('textbox "Value"', 'payments');
        await s.on('button "Apply"');
        await expect(page.getByRole('button', { name: 'Filter service: payments' })).toBeVisible();
        await press('Enter');
        await expect(edit).toBeVisible();
        await s.on('button "Remove filter"');
        await expect(page.getByRole('button', { name: /^Filter service: / })).toHaveCount(0);
        await s.on('button "Filter"');
        await expect(add).toBeVisible();
        await s.on('button "Cancel"');
        await expect(add).toBeHidden();

        const deep =
          '/t/demo/board/b-3?from=now-1h&to=now&refresh=off&f=service%3Dcheckout&var-env=prod';
        await s.goto(deep);
        await s.on('button "Share"');
        await s.on('checkbox "Keep relative"', 'Space');
        await s.on('button "Copy link"');
        await expect
          .poll(() => page.evaluate(() => window.__copied.at(-1) ?? ''))
          .toMatch(/&f=service%3Dcheckout&var-env=prod$/);
        await press('Escape');

        await s.drain('b-1 add filter', async () => {
          await s.goto(url);
          await s.on('button "Filter"');
        });
        await s.drain('b-3 filter dialog', async () => {
          await s.goto(deep);
          await s.on('button "Filter service: checkout"');
        });
        await s.drain('b-3 view with params', () => s.goto(deep));
      });
    },
  };
}

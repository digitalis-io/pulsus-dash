/**
 * Keyboard loops L32 (plan #63 Part C Appendix C.7): the Explore metrics page with a result — the
 * four lists with their searches, steps and edges, the editor's Run keys and Escape, the crosshair,
 * the table's sort buttons, rows and region, and the kinds of chart — and with a query the server refuses (plan #112);
 * and L33 (plan #66 Part C §5.3): Explore › Logs with the stub's stream — the editor, Run, the
 * volume's crosshair, the order options, Wrap lines, the Display menu and Previous and Next error
 * (#368), Filter lines (#288) and the `Log lines`
 * region.
 */
import { expect, test } from '@playwright/test';
import { EXPLORE_RESULT, LOGS_RESULT } from './helpers.ts';
import { inspectorSheet } from './keyboardInspector.ts';
import type { Script } from './keyboardScript.ts';

const ROW = (i: number): RegExp => new RegExp(`^button "stub_metric\\{series="${String(i)}"\\}"$`);
const REGION = 'region "Series. Choose a series to show it alone; choose it again to show all."';

/** Operates every control of what is open, and closes it. */
async function overlayLoop(s: Script): Promise<void> {
  const { page, h } = s;
  const { press } = h;
  await expect(page.getByRole('dialog')).toBeVisible();
  let atTop = false;
  for (let guard = 0; guard < 80; guard++) {
    const [next] = await h.pendingHere();
    if (next === undefined) break;
    const role = next.split(' ')[0] ?? '';
    if (role === 'option') {
      // The arrows go through a list, also from the search over it.
      const inList = async () => /^(?:option|searchbox) /.test(await h.focusName());
      for (let i = 0; i < 6 && !(await inList()); i++) await press('Tab');
      // It opens at what is chosen.
      if (!atTop) await press('Home');
      atTop = true;
      await press('ArrowDown');
    } else if (role === 'radio')
      await s.on(next, next.includes('All but') ? 'ArrowLeft' : 'ArrowRight');
    else await s.on(next, 'End');
  }
  expect(await h.pendingHere()).toEqual([]);
  await press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
}

/** Saved queries (SRF-083) on a query page with an answer: the form, the line over the query, the list and its rows. */
async function savedLoop(s: Script, field: string, openForm: () => Promise<void>): Promise<void> {
  const { page, h } = s;
  const { press } = h;
  const NAME = 'textbox "Name"';
  const line = page.locator('[data-saved-line]');
  const closed = () => expect(page.getByRole('dialog')).toHaveCount(0);
  const form = async () => {
    await openForm();
    await expect.poll(() => h.focusName()).toBe(NAME);
  };
  await form();
  await s.on('radio "Personal"', 'ArrowRight');
  await s.on('radio "Everybody"', 'ArrowLeft');
  await s.on('button "Cancel"');
  await closed();
  await form();
  await h.type('Keys');
  await s.on('button "Save"');
  await expect(line).toContainText('Keys · Personal');
  // Changed, and saved over it.
  await s.focus(field);
  await press('ControlOrMeta+End');
  await h.type(' ');
  await s.on('button "Save changes"');
  await expect(line).not.toContainText('changed since');
  await form();
  await s.on('radio "Change “Keys”"', 'ArrowDown');
  await s.on('radio "Save as a new one"', 'ArrowUp');
  await press('Escape');
  await closed();

  const FIND = 'searchbox "Find by name or query"';
  const list = async () => {
    await s.on('button "Saved queries"');
    await expect.poll(() => h.focusName()).toBe(FIND);
    await expect(page.locator('[data-saved-row]')).toHaveCount(1);
  };
  const MORE = 'button "More for “Keys”"';
  await list();
  await h.type('zzz');
  await s.on('button "Clear the search"');
  await s.menuItem(MORE, 'Rename…');
  await expect.poll(() => h.focusName()).toBe(NAME);
  await press('Enter');
  await s.menuItem(MORE, 'Delete…');
  await s.on('button "Cancel"');
  await s.on('button "Close"');
  await closed();
  await list();
  await press('ArrowDown');
  await expect.poll(() => h.focusName()).toMatch(/^button "Keys /);
  await press('Enter');
  await closed();
  await s.on('button "Go on without the name “Keys”"');
  await expect(line).toHaveCount(0);
  await list();
  await s.menuItem(MORE, 'Delete…');
  await s.on('button "Delete"');
  await expect(page.getByText(/^Nothing is saved yet/)).toBeVisible();
  await press('Escape');
  await closed();
}

/** The three links of the switch in the header, on the page `url`: each leads to its page, the time goes along. */
async function switchLoop(s: Script, url: string): Promise<void> {
  for (const [name, path] of [
    ['Logs LogQL', '/t/demo/query/logql'],
    ['Traces TraceQL', '/t/demo/query/traceql'],
    ['Metrics PromQL', '/t/demo/query/promql'],
  ] as const) {
    await s.goto(url);
    await s.on(`link "${name}"`);
    await expect.poll(() => s.path()).toBe(path);
    await s.ready();
    // The focus is on the switch of the next page.
    await expect.poll(() => s.h.focusName()).toBe(`link "${name}"`);
  }
}

/** Each field and arrow in the rows of a query's functions, with what it opens. */
async function stepFields(s: Script, q: string): Promise<void> {
  const { page, h } = s;
  const url = `/t/demo/query/promql?from=now-1h&to=now&refresh=off&q=${encodeURIComponent(q)}`;
  const FIELD =
    /^(?:button|textbox) "(?:Time of|Unit of|Labels of|Values of \w+"|Number of|What |How |Earlier: |Later: |Take )/;
  const begin = async () => {
    await s.goto(url);
    await expect(page.locator('[data-steps]')).toBeVisible();
  };
  await begin();
  for (let guard = 0; guard < 60; guard++) {
    // The numbers of a row, and which way it can go, come with the reads of the lists.
    await page.waitForTimeout(300);
    const next = (await h.pendingHere()).find((k) => FIELD.test(k));
    if (next === undefined) {
      if (s.search()['q'] === q) return;
      // What a step before it has made of the query is done with.
      await begin();
      continue;
    }
    await s.on(next);
    if ((await page.getByRole('dialog').count()) > 0) await overlayLoop(s);
  }
  throw new Error(`the functions of ${q} keep changing`);
}

/** L32, in K4. */
export async function promqlLoop(s: Script): Promise<void> {
  const { page, h } = s;
  const { press } = h;
  await test.step('L32 Explore metrics', async () => {
    await s.goto(EXPLORE_RESULT);
    const table = page.getByRole('table');
    await expect(table.getByRole('row')).toHaveCount(4);

    // The lists: from the search over all into the first, through the rows, across the lists and back.
    await s.focus('textbox "Search metrics, labels, values and functions at once"');
    for (const list of ['Metrics', 'Labels', 'Values']) {
      await press(list === 'Metrics' ? 'ArrowDown' : 'ArrowRight');
      await expect.poll(() => h.focusName()).toBe(`grid "${list}"`);
    }
    // Each has a search behind its glass.
    for (const [name, list] of [
      ['metric', 'Metrics'],
      ['label', 'Labels'],
      ['value', 'Values'],
    ]) {
      await s.on(`button "Find a ${name ?? ''}"`);
      await expect.poll(() => h.focusName()).toBe(`searchbox "Find a ${name ?? ''}"`);
      await press('ArrowDown');
      await expect.poll(() => h.focusName()).toBe(`grid "${list ?? ''}"`);
    }
    await s.on('button "Same family and other metrics"');

    // A label in hand has two switches, and a way back to the values of all.
    await s.focus('grid "Labels"');
    await press('Enter');
    await s.on('button "Is there"');
    await s.on('button "Is there"');
    await s.on('button "Is missing"');
    await s.on('button "Is missing"');
    await expect.poll(() => s.search()['q']).toBe('http_requests_total');
    await s.on('button "Values of every label"');

    // The rate that the server draws is a step: out, and the function on again.
    await s.on('button "Take rate out"');
    await expect.poll(() => s.search()['rate']).toBe('off');
    await s.on('button "Function"');
    await expect.poll(() => h.focusName()).toBe('searchbox "Find a function"');
    await press('ArrowDown');
    await expect.poll(() => h.focusName()).toBe('grid "Functions"');
    await press('Space');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(() => s.search()['q']).toContain('rate(');
    await s.on('button "Undo"');
    await expect.poll(() => s.search()['q']).toBe('http_requests_total');

    // Each list folds by its arrow, and opens again.
    for (const list of ['Metrics', 'Labels', 'Values']) {
      await s.on(`button "${list}"`);
      await s.on(`button "${list}"`);
    }

    await s.focus('textbox "PromQL query"');
    await press('End');
    await press('Space');
    await press('Escape');
    await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeFocused();
    await s.on('button "Run"');
    await s.on('button "Undo"');
    await expect.poll(() => s.search()['q']).toBe('http_requests_total');

    // Another query, empty at first; the same once more; one hidden, shown, worked on and taken out.
    const queries = () => new URL(page.url()).searchParams.getAll('q').length;
    await s.on('button "Add query"');
    await expect.poll(queries).toBe(2);
    await s.on('button "Take query B out"');
    await expect.poll(queries).toBe(1);
    await s.on('button "Copy query A as another one"');
    await expect.poll(queries).toBe(2);
    await s.on('button "Hide query B"');
    await s.on('button "Show query B"');
    await s.on('button "Query A: http_requests_total"');
    await s.on('button "Take query B out"');
    await expect.poll(queries).toBe(1);

    await s.on('slider "Crosshair: Query result"', 'ArrowRight');

    await s.on('button "Labels" #2');
    await s.on('button "Now"');
    await s.on('button "Average"');
    await s.on('button "Highest"');

    for (const i of [0, 1, 2]) {
      await s.on(ROW(i));
      await press('Enter');
    }

    await s.focus(REGION);

    // Down the kinds of chart to the last, and up again to Stat.
    await s.on('button "Kind of chart: Auto (Line)"');
    await expect(page.getByRole('menu')).toBeVisible();
    await press('Home');
    for (let i = 0; i < 7; i++) await press('ArrowDown');
    for (let i = 0; i < 3; i++) await press('ArrowUp');
    await press('Enter');
    await expect.poll(() => s.search()['vis']).toBe('stat');
    // Each series is a tile that opens the Inspector (T25, #192, T22-019), all of them one tab stop: the arrows,
    // Home and End go through them, and each is named by its series and value. No Explore pivot;
    // Edit query focuses the query editor.
    const statUrl = page.url();
    const heading = page.locator('[data-inspector]').getByRole('heading', { level: 2 });
    const statTiles = page
      .getByRole('group', { name: 'Query result: 3 tiles' })
      .getByRole('button');
    const TILE = /^button "[012]: /;
    /** The first series of the stub, the lowest and so the last tile. */
    const inspectFirst = async () => {
      if (page.url() !== statUrl) await s.goto(statUrl);
      await page.locator('[data-chart-frame][data-frame-ready="true"]').waitFor();
      await s.focus(TILE);
      await press('End');
      await expect.poll(() => h.focusName()).toMatch(/^button "0: /);
      await press('Enter');
      await expect(heading).toHaveText('Query result');
      await expect(heading).toBeFocused();
    };
    await expect(statTiles).toHaveCount(3);
    await s.focus(TILE);
    await press('Home');
    for (const i of [1, 2]) {
      await press('ArrowRight');
      await expect(statTiles.nth(i)).toBeFocused();
    }
    for (const i of [1, 0]) {
      await press('ArrowLeft');
      await expect(statTiles.nth(i)).toBeFocused();
    }
    await inspectorSheet(s, {
      open: inspectFirst,
      opener: statTiles.last(),
      query: 'http_requests_total',
      frame: page.locator('[data-chart-frame]'),
      afterEdit: async () => {
        await expect.poll(() => h.focusName()).toBe('textbox "PromQL query"');
      },
    });
    await s.menuItem('button "Kind of chart: Stat"', 0);
    await expect.poll(() => s.search()['vis']).toBeUndefined();

    // A query refused before it runs (Explore has no variables, plan #112 §10 Q1; a templated
    // panel opened in Explore, L24, gives the same): the error, and the vis options without a
    // result.
    await s.goto(
      `/t/demo/query/promql?from=now-1h&to=now&refresh=off&q=${encodeURIComponent('up{r="$r"}')}`,
    );
    await expect(page.getByRole('alert')).toContainText('no value for variable $r');

    // The filter of a link goes; the Inspector's own way to an alert; the link of the query.
    await s.goto(`${EXPLORE_RESULT}&f=series%3D0`);
    await s.on('button "Remove filter series=0"');
    // A scalar has a table of one row.
    await s.goto(
      `/t/demo/query/promql?from=now-1h&to=now&refresh=off&q=${encodeURIComponent('1 + 1')}`,
    );
    await s.on('button "Labels" #2');
    await s.on('textbox "Number of +"');
    await s.on('button "Kind of chart: Auto (Stat)"');
    await press('Escape');
    await s.on('button "Take + out"');
    await s.goto(statUrl);
    await inspectFirst();
    // A label of the series as a filter: the metric hasn't it, so nothing changes and the sheet stays.
    await s.on('button "Only series 0"');
    await s.on('button "Not series 0"');
    // Of the Inspector, which the page's own stands behind.
    await s.on('button "Create alert"');
    await expect.poll(() => s.path()).toBe('/t/demo/alerts/rules/new');
    await s.goto(EXPLORE_RESULT);
    await s.on('button "Share"');
    await s.on('button "Copy link"');
    await press('Escape');

    await s.goto(EXPLORE_RESULT);
    await savedLoop(s, 'textbox "PromQL query"', () => s.on('button "Save query…"'));

    // Add to a board (SRF-082): a board there is, or a new one, and the way back.
    await s.goto(EXPLORE_RESULT);
    const FIND = 'searchbox "Find a board"';
    const addTo = async () => {
      await s.on('button "Add to a board"');
      await expect.poll(() => h.focusName()).toBe(FIND);
    };
    await addTo();
    await h.type('a');
    await s.on('button "Clear the filter"');
    await s.focus(FIND);
    // Through the boards: the last one is chosen.
    await press('ArrowDown');
    await press('End');
    await expect(page.getByRole('treeitem', { selected: true })).toBeFocused();
    await s.on('textbox "Panel title"', 'End');
    await s.on('button "Add"');
    await expect.poll(() => h.focusName()).toMatch(/^link "Open /);
    await press('Enter');
    await expect.poll(() => s.path()).toMatch(/^\/t\/demo\/board\//);
    await s.goto(EXPLORE_RESULT);
    await addTo();
    await s.focus('radio "Existing board"');
    await press('ArrowRight');
    await press('Space');
    await s.on('button "Add"');
    await expect(page.getByText('Enter a name')).toBeVisible();
    await s.on('textbox "Name"', 'End');
    await s.on(/^button ".*Folder"$/);
    await press('Escape');
    await s.on('button "Cancel"');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // Create alert (#528 §3.5): a new rule with the query, handed over in navigation state.
    await s.goto(EXPLORE_RESULT);
    await s.on('button "Create alert"');
    await expect.poll(() => s.path()).toBe('/t/demo/alerts/rules/new');

    // A query with two sides: which one the lists are about, and the steps of each.
    const ratio =
      'sum(rate(http_requests_total[5m])) / sum(rate(http_requests_total[5m] offset 1d))';
    await s.goto(
      `/t/demo/query/promql?from=now-1h&to=now&refresh=off&vis=line&q=${encodeURIComponent(ratio)}`,
    );
    const bothSides = async () => {
      await s.focus('radio "Both sides"');
      await press('ArrowRight');
      await press('ArrowRight');
      await press('ArrowLeft');
    };
    await bothSides();
    await s.on('button "Kind of chart: Line"');
    await press('Escape');
    // The later of two alike first: without it the other has its name.
    for (const step of ['rate', 'sum']) {
      await s.on(`button "Take ${step} out" #2`);
      await s.goto(
        `/t/demo/query/promql?from=now-1h&to=now&refresh=off&q=${encodeURIComponent(ratio)}`,
      );
    }
    await s.on('button "Take offset out"');
    await s.goto(
      `/t/demo/query/promql?from=now-1h&to=now&refresh=off&q=${encodeURIComponent('http_requests_in_flight / payments_pool_waiting')}`,
    );
    await bothSides();
    await s.on('button "Take / out"');
    // What went is said, with a way back beside the page's own.
    await s.on('button "Undo" #2');

    // The functions of a query: their values, what each opens, and their order.
    for (const q of [
      'sum by (service) (rate(http_requests_total[5m])) > 5',
      ratio,
      'histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))',
      'avg(http_requests_in_flight)',
      'cache_hits_total / cache_misses_total',
    ])
      await stepFields(s, q);
    await bothSides();

    // A pattern of a label's values: how it fits, its text, and the other way round.
    await s.goto(EXPLORE_RESULT);
    await s.focus('grid "Labels"');
    await press('Enter');
    await s.on('button "Pattern"');
    await expect.poll(() => h.focusName()).toMatch(/^textbox "Text to look for in /);
    await h.type('a');
    await s.on('button "How it fits"');
    await overlayLoop(s);
    await s.on('button "Not"');
    await s.on('button "Not"');
    await s.on('button "Add"');
    await expect.poll(() => s.search()['q']).toContain('=~".*a.*"');

    // Before a metric: the tiles, each a query, and back. Then Clear.
    await s.goto('/t/demo/query/promql');
    const tiles = page.locator('main ul button[data-type]');
    const N = 24;
    for (let i = 0; i < N; i++) {
      await expect(tiles).toHaveCount(N);
      const name = (await tiles.nth(i).getAttribute('aria-label')) ?? '';
      await s.on(`button "${name}"`);
      await expect(tiles).toHaveCount(0);
      // What no query before had: the steps of a percentile and an average, and the rows of its answer.
      await expect(page.getByRole('table')).toBeVisible();
      const own = async () => {
        // The answer to the step before may change what there is.
        await page.waitForTimeout(300);
        const mine = /^button "(?:stub_bucket|\d+ series"|Take |Kind of chart: )/;
        return (await h.pendingHere()).find((k) => mine.test(k));
      };
      for (let k = await own(); k !== undefined; k = await own()) {
        await s.on(k);
        if (k.includes('Kind of chart')) await press('Escape');
      }
      await s.on('button "Clear"');
    }
    await switchLoop(s, EXPLORE_RESULT);
  });
}

/** L33, in K5. */
export async function logqlLoop(s: Script): Promise<void> {
  const { page, h } = s;
  const { press } = h;
  await test.step('L33 Explore logs', async () => {
    await s.goto(LOGS_RESULT);
    const rows = page.getByRole('list', { name: 'Log lines' }).locator('[data-log-row]');
    await expect(rows).toHaveCount(30);

    await s.focus('textbox "LogQL query"');
    await press('End');
    await press('Enter');
    await expect(rows).toHaveCount(30);
    // Nothing else is written than what shows, so Run is pale, and the button before it has the focus.
    await press('Escape');
    await expect(page.getByRole('button', { name: 'Share', exact: true })).toBeFocused();
    await s.focus('textbox "LogQL query"');
    await press('End');
    await press('Space');
    await press('Escape');
    await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeFocused();
    await s.on('button "Run"');
    await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Share', exact: true })).toBeFocused();

    await s.on('slider "Crosshair: Log volume"', 'ArrowRight');

    // The order options: a toggle group whose arrow keys move the one tab stop and Space selects.
    // A new order is a new run; the lines before stay meanwhile, and the focus where it was.
    await s.on('radio "Newest first"', 'Space');
    await press('ArrowRight');
    await press('Space');
    await expect.poll(() => s.search()['dir']).toBe('forward');
    await expect(rows).toHaveCount(30);
    await expect(page.getByRole('radio', { name: 'Oldest first' })).toBeFocused();
    await press('ArrowLeft');
    await press('Space');
    await expect.poll(() => s.search()['dir']).toBeUndefined();
    await expect(rows).toHaveCount(30);

    // Show › Patterns (#376, T26-040): a toggle group (the arrow keys move its tab stop, Space
    // selects). In Patterns, Baseline and Sort are selects: Home, ArrowDown to the last option and
    // Enter (Baseline's last is its default; Sort's is A–Z, so Care is picked again after it); the
    // patterns region is a tab stop whose Enter focuses its first row. Then Lines again.
    await s.on('radio "Lines"', 'Space');
    await press('ArrowRight');
    await press('Space');
    await expect.poll(() => s.search()['view']).toBe('patterns');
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
    await expect(page.locator('[data-pattern-row]').first()).toBeVisible();
    await s.on('region "Log patterns"');
    await s.on('radio "Patterns"', 'ArrowLeft');
    await press('Space');
    await expect.poll(() => s.search()['view']).toBeUndefined();
    await expect(rows).toHaveCount(30);

    await s.on('checkbox "Wrap lines"', 'Space');
    await expect.poll(() => s.search()['wrap']).toBe('on');
    await press('Space');
    await expect.poll(() => s.search()['wrap']).toBeUndefined();

    // Display › Minimap (T26-010): Space toggles it and keeps the menu open, Enter toggles it back
    // and closes the menu. Then Previous and Next error (T26-004) keep the focus.
    await s.on('button "Display"');
    const display = page.getByRole('menu', { name: 'Display' });
    await expect(display).toBeVisible();
    await s.on('menuitemcheckbox "Minimap"', 'Space');
    await expect.poll(() => s.search()['minimap']).toBe('off');
    await expect(page.locator('[data-log-minimap]')).toHaveCount(0);
    await press('Enter');
    await expect(display).toBeHidden();
    await expect.poll(() => s.search()['minimap']).toBeUndefined();
    await s.on('button "Next error"');
    await expect(page.getByRole('button', { name: 'Next error' })).toBeFocused();
    await s.on('button "Previous error"');

    // Filter lines (#288): typing narrows the loaded lines; the clear button returns focus to the
    // field; Escape clears it too.
    const filtered = page.locator('[data-log-filtered] [data-log-row]');
    await s.on('searchbox "Filter lines"', 'End');
    await h.type('line 1');
    await expect(filtered).toHaveCount(11);
    await s.on('button "Clear filter"');
    await expect(filtered).toHaveCount(0);
    await expect(page.getByRole('searchbox', { name: 'Filter lines' })).toBeFocused();
    await h.type('line 29');
    await expect(filtered).toHaveCount(1);
    await press('Escape');
    await expect(filtered).toHaveCount(0);

    // The second `Log lines` region: the card's section is the first, the scroller the second.
    await s.focus('region "Log lines" #2');

    // The box, the chips, the fields and Undo (SRF-035, SRF-081).
    await s.goto(LOGS_RESULT);
    await expect(rows).toHaveCount(30);
    const q = () => s.search()['q'];
    await press('/');
    const box = page.getByRole('combobox', { name: 'Search the logs' });
    await expect(box).toBeFocused();
    await h.type('stat');
    await press('ArrowDown');
    await press('Enter');
    await expect(box).toHaveValue('status:');
    await h.type('504');
    await press('Escape');
    await press('Enter');
    await expect.poll(q).toBe('{service_name="stub"} | json | status="504"');
    await expect(rows).toHaveCount(30);
    await s.on('button "Turn “status is 504” into its opposite"');
    await expect.poll(q).toBe('{service_name="stub"} | json | status!="504"');
    await s.on('button "Remove “status is not 504”"');
    await expect.poll(q).toBe('{service_name="stub"}');
    await s.on('button "Undo"');
    await expect.poll(q).toBe('{service_name="stub"} | json | status!="504"');
    await expect(rows).toHaveCount(30);
    // A text in the lines: written, opened by its chip, folded by Escape, and taken out (T09-029).
    await s.focus('textbox "Text to look for"');
    await h.type('a');
    await press('Enter');
    await expect.poll(q).toBe('{service_name="stub"} |= "a" | json | status!="504"');
    await expect.poll(() => h.focusName()).toBe('textbox "Text to look for"');
    await s.on('button "Change “contains a”"');
    await expect(page.locator('input[value="a"]')).toBeFocused();
    await press('Escape');
    await expect.poll(() => h.focusName()).toBe('button "Change “contains a”"');
    await s.on('button "Remove “contains a”"');
    await expect.poll(() => h.focusName()).toBe('textbox "Text to look for"');
    await h.type('a');
    await press('Enter');
    await s.on('button "Change “contains a”"');
    await s.on('button "Remove this text"');
    await expect.poll(q).toBe('{service_name="stub"} | json | status!="504"');
    await expect(rows).toHaveCount(30);
    // The menu has the first of this name, the lists the second.
    await s.on('button "Show whole names" #2');
    await s.on('button "Show whole names" #2');
    await s.on('button "Find a field"');
    await expect(page.getByRole('searchbox', { name: 'Find a field' })).toBeFocused();
    await press('ArrowDown');
    await press('ArrowDown');
    await press('x');
    await expect.poll(q).toBe('{service_name="stub", level!="info"} | json | status!="504"');

    await s.goto(LOGS_RESULT);
    await expect(rows).toHaveCount(30);
    await savedLoop(s, 'textbox "LogQL query"', () => s.on('button "Save query…"'));

    // Create alert (#528 §3.5).
    await s.goto(LOGS_RESULT);
    await s.on('button "Create alert"');
    await expect.poll(() => s.path()).toBe('/t/demo/alerts/rules/new');

    await s.goto(LOGS_RESULT);
    // Back to the lines of everything.
    await s.on('button "Clear"');
    await expect.poll(() => s.search()['q']).toBe('{service_name=~".+", service_name!="edge"}');
    await s.on('button "Undo"');
    await expect.poll(() => s.search()['q']).toBe('{service_name="stub"}');
    await switchLoop(s, LOGS_RESULT);

    await s.goto('/t/demo/query/logql');
  });
}

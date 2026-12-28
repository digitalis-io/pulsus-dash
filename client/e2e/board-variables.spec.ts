/**
 * `e2e:board-variables` (#289 §5; SRF-017, T07-013): a board with a query variable `node`
 * (multi, All as `.+`) against the PulsusDB fake through the http-mode BFF. Without a `var-` the
 * board runs every panel with All and no "Set a value"; a pick in the picker adds `var-node` and
 * redraws only the three `$node` panels with the picked value; Back returns to All. The window is
 * the one of the `variables-*` transcripts. `e2e:board-variables-editor` (#300) defines the same
 * `node` variable on a board without variables in Edit mode, saves it, and reloads to "Node: All". A title with
 * `$node` shows what is picked (#888, SRF-080). All as the listed values (#888): a list of two nodes while the
 * metric has three shows two series; a list too long to send shows all three, and says so.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, deleteBoard, panelSpec } from './boardApi.ts';
import { fakeRequests } from './fake.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';
const NODE_PANELS = ['Uptime', 'Queries', 'Memory'];

const boardUrl = (uid: string): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

const nodeQuery = (metric: string, regex: string): string =>
  `sum by (instance) (vars_${metric}{instance=~"${regex}"})`;

test.describe('e2e:board-variables (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('e2e:board-variables All, a pick and Back', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    const created = await request.post(BOARDS_API, {
      data: {
        spec: {
          title: `V1 ${info.project.name} ${crypto.randomUUID()}`,
          variables: [
            {
              name: 'node',
              label: 'Node',
              kind: 'query',
              query: { lang: 'promql', text: 'label_values(vars_uptime, instance)' },
              multi: true,
              includeAll: true,
              allValue: '.+',
              default: ['$__all'],
              sort: 'alphaAsc',
              refresh: 'timeChange',
            },
          ],
          panels: [
            panelSpec({
              id: 'p-1',
              title: 'Uptime',
              text: nodeQuery('uptime', '$node'),
              grid: [0, 0, 6, 6],
              vis: { kind: 'line' },
            }),
            panelSpec({
              id: 'p-2',
              title: 'Queries',
              text: nodeQuery('queries', '$node'),
              grid: [6, 0, 6, 6],
              vis: { kind: 'line' },
            }),
            panelSpec({
              id: 'p-3',
              title: 'Memory',
              text: nodeQuery('memory', '$node'),
              grid: [0, 6, 6, 6],
              vis: { kind: 'line' },
            }),
            panelSpec({
              id: 'p-4',
              title: 'Targets',
              text: 'sum(vars_targets)',
              grid: [6, 6, 6, 6],
              vis: { kind: 'line' },
            }),
            panelSpec({
              id: 'p-5',
              title: 'Up',
              text: 'sum(vars_up)',
              grid: [0, 12, 6, 6],
              vis: { kind: 'line' },
            }),
          ],
          sections: [],
        },
      },
    });
    expect(created.status()).toBe(201);
    uid = ((await created.json()) as { uid: string }).uid;

    await page.goto(boardUrl(uid));
    const chip = page.getByRole('button', { name: 'Variable Node: All' });
    await expect(chip).toBeVisible();
    for (const title of [...NODE_PANELS, 'Targets', 'Up']) {
      await expect(panel(page, title).locator('[data-frame-ready="true"]')).toHaveCount(1);
    }
    await expect(page.getByText(/Set a value/)).toHaveCount(0);
    for (const m of ['uptime', 'queries', 'memory']) {
      expect(await fakeRequests(request, { query: nodeQuery(m, '.+') })).not.toHaveLength(0);
    }

    // A pick: the multi-select list toggles n1 (clearing All), then Apply. The fake keeps every
    // request since it started, so the n1 queries are counted before. Only the visible run is
    // counted (the view's 15 s step, meeting the window): the range store also prefetches the
    // flanks and the zoom-out ladder at once.
    const [fromS, toS] = [Date.parse(FROM) / 1000, Date.parse(TO) / 1000];
    const n1 = async (m: string) =>
      (await fakeRequests(request, { query: nodeQuery(m, '(?-i:(?:n1))') })).filter(
        (r) => r.step === '15' && Number(r.start) <= toS && Number(r.end) >= fromS,
      ).length;
    const before = await Promise.all(['uptime', 'queries', 'memory'].map(n1));
    await chip.click();
    const dialog = page.getByRole('dialog', { name: 'Variable Node' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('option', { name: 'n1', exact: true }).click();
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await expect(page).toHaveURL(/[?&]var-node=n1(&|$)/);
    await expect(page.getByRole('button', { name: 'Variable Node: n1' })).toBeVisible();
    for (const [i, m] of ['uptime', 'queries', 'memory'].entries()) {
      await expect.poll(() => n1(m)).toBe((before[i] ?? 0) + 1);
    }
    for (const title of NODE_PANELS) {
      await expect(panel(page, title).locator('[data-frame-ready="true"]')).toHaveCount(1);
    }

    await page.goBack();
    await expect(page.getByRole('button', { name: 'Variable Node: All' })).toBeVisible();
    await expect(page).not.toHaveURL(/var-node=/);
  });

  test('e2e:board-variables a title shows what is picked, also after a reload (#888)', async ({
    page,
    request,
  }, info) => {
    test.setTimeout(120_000);
    const created = await request.post(BOARDS_API, {
      data: {
        spec: {
          title: `V4 ${info.project.name} ${crypto.randomUUID()}`,
          variables: [
            {
              name: 'node',
              label: 'Node',
              kind: 'query',
              query: { lang: 'promql', text: 'label_values(vars_uptime, instance)' },
              multi: true,
              includeAll: true,
              allValue: '.+',
              default: ['$__all'],
              sort: 'alphaAsc',
              refresh: 'timeChange',
            },
          ],
          panels: [
            panelSpec({
              id: 'p-1',
              title: 'Uptime of $node',
              text: 'sum(vars_targets)',
              grid: [0, 0, 6, 6],
              vis: { kind: 'line' },
            }),
          ],
          sections: [
            {
              id: 's-1',
              title: 'About ${node}',
              collapsed: false,
              panels: [
                panelSpec({
                  id: 'p-2',
                  title: 'Up beside $node',
                  text: 'sum(vars_up)',
                  grid: [0, 0, 6, 6],
                  vis: { kind: 'line' },
                }),
              ],
            },
          ],
        },
      },
    });
    expect(created.status()).toBe(201);
    uid = ((await created.json()) as { uid: string }).uid;

    const shows = async (picked: string): Promise<void> => {
      for (const title of [`Uptime of ${picked}`, `Up beside ${picked}`]) {
        await expect(panel(page, title).locator('[data-frame-ready="true"]')).toHaveCount(1);
      }
      await expect(
        page.getByRole('button', { name: `About ${picked}`, exact: true }),
      ).toBeVisible();
    };
    await page.goto(boardUrl(uid));
    await shows('All');
    await page.getByRole('button', { name: 'Variable Node: All' }).click();
    const dialog = page.getByRole('dialog', { name: 'Variable Node' });
    await dialog.getByRole('option', { name: 'n1', exact: true }).click();
    await dialog.getByRole('option', { name: 'n2', exact: true }).click();
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await shows('n1, n2');
    await page.reload();
    await shows('n1, n2');

    // The full screen has the same name; the editor has the text, and says what it shows.
    await page.getByRole('button', { name: 'Full screen: Uptime of n1, n2' }).click();
    const full = page.getByRole('dialog', { name: 'Uptime of n1, n2' });
    await expect(full.locator('[data-frame-ready="true"]')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(full).toBeHidden();
    await page.getByRole('button', { name: 'Panel menu: Uptime of n1, n2' }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit panel' });
    const field = editor.getByRole('textbox', { name: 'Title', exact: true });
    await expect(field).toHaveValue('Uptime of $node');
    await expect(field).toHaveAccessibleDescription('Shows: Uptime of n1, n2');
    await expect(editor.locator('[data-preview-title]')).toHaveText('Uptime of n1, n2');
  });

  test('e2e:board-variables All as the values in the list (#888)', async ({
    page,
    request,
  }, info) => {
    test.setTimeout(120_000);
    const listed = (match: string): string => `sum by (instance) (vars_listed{instance${match}})`;
    const line = (id: string, title: string, text: string, y: number) =>
      panelSpec({ id, title, text, grid: [0, y, 6, 8], vis: { kind: 'line' } });
    const created = await request.post(BOARDS_API, {
      data: {
        spec: {
          title: `V5 ${info.project.name} ${crypto.randomUUID()}`,
          variables: [
            {
              name: 'node',
              label: 'Node',
              kind: 'query',
              query: { lang: 'promql', text: 'label_values(vars_uptime, instance)' },
              multi: true,
              includeAll: true,
              allMode: 'listed',
              default: ['$__all'],
              sort: 'alphaAsc',
              refresh: 'timeChange',
            },
          ],
          panels: [
            line('p-1', 'Nodes', listed('=~"$node"'), 0),
            line('p-2', 'Other nodes', listed('!~"$node"'), 8),
          ],
          sections: [],
        },
      },
    });
    expect(created.status()).toBe(201);
    uid = ((await created.json()) as { uid: string }).uid;
    const names = async (): Promise<string[]> =>
      (await panel(page, 'Nodes').locator('[data-panel-legend="table"] tr').allTextContents())
        .map((r) => /n\d/.exec(r)?.[0] ?? '')
        .filter((n) => n !== '')
        .sort();
    const every = async () =>
      (await fakeRequests(request, { query: listed('=~".+"') })).length +
      (await fakeRequests(request, { query: listed('!~".+"') })).length;

    const before = await every();
    await page.goto(boardUrl(uid));
    await expect(page.getByRole('button', { name: 'Variable Node: All' })).toBeVisible();
    await expect(panel(page, 'Nodes').locator('[data-frame-ready="true"]')).toHaveCount(1);
    await expect.poll(names).toEqual(['n1', 'n2']);
    await expect(page.locator('[data-wide-note]')).toHaveCount(0);
    expect(await every()).toBe(before);

    // 201 nodes: every value of the label where the query allows it, said on the panel; else nothing is sent.
    await page.route('**/api/dash/v1/variables/values*', async (r) => {
      const answer = await r.fetch();
      const body = (await answer.json()) as { values: string[] };
      body.values = Array.from({ length: 201 }, (_, i) => `n${String(i)}`);
      await r.fulfill({ response: answer, json: body });
    });
    await page.reload();
    await expect(panel(page, 'Nodes').locator('[data-wide-note]')).toHaveText(
      'Every value of Node',
    );
    await expect(panel(page, 'Nodes').locator('[data-wide-note]')).toHaveAttribute(
      'title',
      'All of Node is over 200 values: this panel takes every value of the label, listed or not.',
    );
    await expect.poll(names).toEqual(['n1', 'n2', 'n3']);
    await expect(
      panel(page, 'Other nodes').getByText('Too many values selected for Node'),
    ).toBeVisible();
    expect(await fakeRequests(request, { query: listed('!~".+"') })).toHaveLength(0);
  });

  test('e2e:board-variables a refused list is asked for again (#826)', async ({
    page,
    request,
  }, info) => {
    const created = await request.post(BOARDS_API, {
      data: {
        spec: {
          title: `V3 ${info.project.name} ${crypto.randomUUID()}`,
          variables: [
            {
              name: 'node',
              label: 'Node',
              kind: 'query',
              query: { lang: 'promql', text: 'label_values(vars_uptime, instance)' },
              multi: false,
              includeAll: false,
              sort: 'alphaAsc',
              refresh: 'timeChange',
            },
          ],
          panels: [
            panelSpec({
              id: 'p-1',
              title: 'Uptime',
              text: nodeQuery('uptime', '$node'),
              grid: [0, 0, 6, 6],
              vis: { kind: 'line' },
            }),
          ],
          sections: [],
        },
      },
    });
    expect(created.status()).toBe(201);
    uid = ((await created.json()) as { uid: string }).uid;
    let asked = 0;
    await page.route('**/api/dash/v1/variables/values*', async (r) => {
      asked += 1;
      if (asked > 1) return r.continue();
      return r.fulfill({
        status: 429,
        headers: { 'Retry-After': '2' },
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'budget_exhausted', message: 'busy' } }),
      });
    });
    await page.goto(boardUrl(uid));
    const uptime = panel(page, 'Uptime');
    await expect.poll(() => asked).toBe(1);
    await expect(uptime.getByText('Loading')).toBeVisible();
    await expect(page.getByText(/Set a value/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Variable Node: n1' })).toBeVisible();
    await expect(uptime.locator('[data-frame-ready="true"]')).toHaveCount(1);
    expect(asked).toBe(2);
  });

  test('e2e:board-variables-editor defines node in Edit mode', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    const created = await request.post(BOARDS_API, {
      data: {
        spec: {
          title: `V2 ${info.project.name} ${crypto.randomUUID()}`,
          panels: NODE_PANELS.map((title, i) =>
            panelSpec({
              id: `p-${String(i + 1)}`,
              title,
              text: nodeQuery(['uptime', 'queries', 'memory'][i] ?? 'uptime', '$node'),
              grid: [(i % 2) * 6, Math.floor(i / 2) * 6, 6, 6],
              vis: { kind: 'line' },
            }),
          ),
          sections: [],
        },
      },
    });
    expect(created.status()).toBe(201);
    uid = ((await created.json()) as { uid: string }).uid;

    await page.goto(boardUrl(uid));
    // No definition yet: `$node` is a plain variable chip and the panels wait for a value.
    await expect(page.getByRole('button', { name: 'Variable node: not set' })).toBeVisible();
    await page.getByRole('button', { name: 'Edit board' }).click();
    await page.getByRole('button', { name: 'Variables', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Board variables' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Add variable' }).click();
    const name = dialog.getByRole('textbox', { name: 'Name', exact: true });
    await name.fill('node');
    await dialog.getByRole('textbox', { name: 'Label', exact: true }).fill('Node');
    await dialog
      .getByRole('textbox', { name: 'Values query' })
      .fill('label_values(vars_uptime, instance)');
    await dialog.getByText('Several values', { exact: true }).click();
    await expect(dialog.getByRole('checkbox', { name: 'Several values' })).toBeChecked();
    await dialog.getByText('Include All', { exact: true }).click();
    await expect(dialog.getByRole('checkbox', { name: 'Include All' })).toBeChecked();
    await dialog.getByRole('textbox', { name: 'All value' }).fill('.+');
    await dialog.getByText('Default to All', { exact: true }).click();
    await expect(dialog.getByRole('checkbox', { name: 'Default to All' })).toBeChecked();
    const preview = dialog.getByRole('region', { name: 'Value preview' });
    await expect(preview.getByText('n1', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('button', { name: 'Variables (1)' })).toBeFocused();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('status', { name: 'Save status' })).toHaveText('Saved');

    await page.reload();
    await expect(page.getByRole('button', { name: 'Variable Node: All' })).toBeVisible();
    for (const title of NODE_PANELS) {
      await expect(panel(page, title).locator('[data-frame-ready="true"]')).toHaveCount(1);
    }
    await expect(page.getByText(/Set a value/)).toHaveCount(0);
  });
});

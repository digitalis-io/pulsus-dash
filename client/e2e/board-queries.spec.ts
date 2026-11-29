/**
 * `e2e:board-two-queries` (#204; SRF-030, T07 §4.14 v1): a two-query line panel against the
 * PulsusDB fake through the http-mode BFF. Queries A and B are two requests and two legend rows
 * named by their legend names; the editor adds expression C = `A / B`, sent as its expanded text,
 * and the third row survives save and reload at the multi-query version. The window is the one of
 * the `queries-*` transcripts.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard } from './boardApi.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';
/** The board spec version that adds `queries` (a save stores it or a later one). */
const QUERIES_VERSION = 12;

const boardUrl = (uid: string): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

/** The Series cell of every legend row. */
async function names(p: Locator): Promise<string[]> {
  const rows = p.locator('[data-panel-legend="table"]').getByRole('table').locator('tbody tr');
  return (await rows.locator('td:nth-child(2)').allTextContents()).map((s) => s.trim());
}

test.describe('e2e:board-two-queries (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('e2e:board-two-queries', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `Q1 ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Rates',
        text: '',
        grid: [0, 0, 8, 12],
        queries: [
          { ref: 'A', lang: 'promql', text: 'queries_select_rate', legendFormat: 'selects' },
          { ref: 'B', lang: 'promql', text: 'queries_insert_rate', legendFormat: 'inserts' },
        ],
        vis: { kind: 'line' },
      },
    ]);
    const sent: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/query/promql/range')) {
        sent.push((JSON.parse(r.postData() ?? '{}') as { query?: string }).query ?? '');
      }
    });
    await page.goto(boardUrl(uid));
    const rates = panel(page, 'Rates');
    await expect(rates.locator('[data-frame-ready="true"]')).toHaveCount(1);
    await expect.poll(() => names(rates)).toEqual(['selects', 'inserts']);
    expect([...new Set(sent)].sort()).toEqual(['queries_insert_rate', 'queries_select_rate']);

    await page.getByRole('button', { name: 'Edit board' }).click();
    await expect(page.locator('.react-grid-item')).toHaveCount(1);
    await page.getByRole('button', { name: 'Panel menu: Rates' }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit panel' });
    await editor.getByRole('button', { name: 'Add expression' }).click();
    const c = editor.getByRole('textbox', { name: 'Expression C' });
    await c.fill('A / B');
    await c.press('Enter');
    await editor.getByRole('textbox', { name: 'Legend name C' }).fill('ratio');
    await expect
      .poll(() => sent.includes('(queries_select_rate\n) / (queries_insert_rate\n)'))
      .toBe(true);
    await editor.getByRole('button', { name: 'Done' }).click();
    await expect(editor).toBeHidden();
    await page.keyboard.press('ControlOrMeta+S');
    await expect(page.getByRole('status', { name: 'Save status' })).toHaveText('Saved');
    await page.reload();
    await expect(rates.locator('[data-frame-ready="true"]')).toHaveCount(1);
    await expect.poll(() => names(rates)).toEqual(['selects', 'inserts', 'ratio']);
    const got = await request.get(`${BOARDS_API}/${uid}`);
    const body = (await got.json()) as {
      schema_version: number;
      spec: { panels: { queries?: { ref: string; lang: string; text: string }[] }[] };
    };
    expect(body.schema_version).toBeGreaterThanOrEqual(QUERIES_VERSION);
    expect(body.spec.panels[0]?.queries?.map((q) => [q.ref, q.lang, q.text])).toEqual([
      ['A', 'promql', 'queries_select_rate'],
      ['B', 'promql', 'queries_insert_rate'],
      ['C', 'expression', 'A / B'],
    ]);
  });
});

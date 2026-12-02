/**
 * e2e:panel-field-overrides (#421; VIZ-140, T28-001 to T28-003, T28-006, Chromium) against the
 * PulsusDB fake through the http-mode BFF: a line in bytes whose `^rx.*` override sets bits and
 * whose `rx0` override sets a display name shows `rx0 in` in its legend and tooltip, rx0 in bits
 * (`b`) and tx0 in the panel's bytes (`B`); a stat with a no-value default shows `n/a` on its tile
 * with no finite sample. The window is the one of the `fields-*` transcripts.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { plotOf, plotX } from './helpers.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';

const boardUrl = (uid: string): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

test.describe('e2e:panel-field-overrides (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('a line and a stat with field overrides', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `F1 ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Network',
        text: 'fields_net_bytes',
        grid: [0, 0, 8, 10],
        vis: {
          kind: 'line',
          unit: { id: 'bytes' },
          legendFormat: '{{iface}}',
          fields: {
            overrides: [
              { match: { by: 'regex', pattern: '^rx.*' }, set: { unit: { id: 'bits' } } },
              { match: { by: 'name', name: 'rx0' }, set: { displayName: '{{iface}} in' } },
            ],
          },
        },
      },
      {
        id: 'p-2',
        title: 'Jobs',
        text: 'fields_stat_up',
        grid: [8, 0, 4, 10],
        vis: { kind: 'stat', fields: { defaults: { noValue: 'n/a' } } },
      },
    ]);
    await page.goto(boardUrl(uid));
    const net = panel(page, 'Network');
    await expect(net.locator('[data-frame-ready="true"]')).toHaveCount(1);
    const table = net.locator('[data-panel-legend="table"]').getByRole('table');
    await expect(table.locator('tbody tr')).toHaveCount(3);
    const rows = await table
      .locator('tbody tr')
      .evaluateAll((trs) =>
        trs.map((tr) => [...tr.querySelectorAll('td')].map((td) => (td.textContent ?? '').trim())),
      );
    const byName = new Map(rows.map((r) => [r[1] ?? '', r.slice(2)]));
    expect([...byName.keys()].sort()).toEqual(['rx0 in', 'rx1', 'tx0']);
    for (const v of byName.get('rx0 in') ?? []) expect(v).toMatch(/b$/);
    for (const v of byName.get('tx0') ?? []) expect(v).toMatch(/B$/);

    // Over the 00:30 sample, the tooltip names rx0 by its display name, in bits.
    const frame = net.locator('[data-chart-frame]');
    const plot = await plotOf(frame);
    const box = await frame.boundingBox();
    if (box === null) throw new Error('no box');
    const x = plotX(
      box.x,
      plot,
      Date.parse('2026-01-01T00:30:00.000Z'),
      Date.parse(FROM),
      Date.parse(TO),
    );
    await page.mouse.move(x, box.y + plot.y + plot.height * 0.5);
    const tip = frame.locator('[data-chart-tooltip]');
    await expect(tip).toBeVisible();
    const rx0 = tip.locator('[data-row]').filter({ hasText: 'rx0 in' });
    await expect(rx0.locator('[data-value]')).toHaveText(/b$/);
    const tx0 = tip.locator('[data-row]').filter({ hasText: 'tx0' });
    await expect(tx0.locator('[data-value]')).toHaveText(/B$/);

    const jobs = panel(page, 'Jobs');
    await expect(jobs.locator('[data-frame-ready="true"]')).toHaveCount(1);
    await expect(jobs.getByRole('button', { name: 'empty: n/a' })).toBeVisible();
  });
});

/**
 * e2e:panel-field-overrides (#421; VIZ-140, T28-001 to T28-003, T28-006, Chromium) against the
 * PulsusDB fake through the http-mode BFF: a line in bytes whose `^rx.*` override sets bits and
 * whose `rx0` override sets a display name shows `rx0 in` in its legend and tooltip, rx0 in bits
 * (`b`) and tx0 in the panel's bytes (`B`); a stat with a no-value default shows `n/a` on its tile
 * with no finite sample. The window is the one of the `fields-*` transcripts.
 *
 * #565: `^rx.*` drawn as bars beside a line, on Canvas 2D and, in the engine projects, on the engine:
 * the bars' colours at a sample, none of the line's under it, and the swatches' shapes.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { TIERS } from './engine.ts';
import { plotOf, plotX } from './helpers.ts';
import { decodePng } from './png.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';

const boardUrl = (uid: string, from = FROM, to = TO): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&refresh=off`;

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
        trs.map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent.trim())),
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

  test('e2e:panel-field-overrides: two series as bars beside a line on the right axis', async ({
    page,
    request,
  }, info) => {
    test.setTimeout(120_000);
    // Four minutes around the 00:20 sample, so a bar (a step of 15 s) is many pixels wide.
    const from = '2026-01-01T00:18:00.000Z';
    const to = '2026-01-01T00:22:00.000Z';
    uid = await createBoard(request, `F2 ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Network',
        text: 'fields_net_bytes',
        grid: [0, 0, 8, 10],
        vis: {
          kind: 'line',
          unit: { id: 'bytes' },
          legendFormat: '{{iface}}',
          axes: { left: { scale: { kind: 'linear' } } },
          fields: {
            overrides: [
              {
                match: { by: 'regex', pattern: '^rx.*' },
                set: { style: { drawStyle: 'bars', fillOpacity: 100 } },
              },
              { match: { by: 'name', name: 'tx0' }, set: { axisPlacement: 'right' } },
            ],
          },
        },
      },
    ]);
    const tier = TIERS[info.project.name];
    const legs = [
      { query: '&engine=canvas2d', engine: 'canvas2d' },
      ...(tier === undefined ? [] : [{ query: tier.query, engine: tier.engine }]),
    ];
    for (const leg of legs) {
      await page.goto(boardUrl(uid, from, to) + leg.query);
      const net = panel(page, 'Network');
      const canvas = net.locator(`canvas[data-engine="${leg.engine}"]`).first();
      await expect(canvas, leg.engine).toBeVisible({ timeout: 30_000 });
      await expect(net.locator('[data-frame-ready="true"]')).toHaveCount(1);
      const rows = net.locator('[data-panel-legend="table"] tbody tr');
      await expect(rows).toHaveCount(3);
      const swatches = new Map(
        await rows.evaluateAll((trs) =>
          trs.map((tr): [string, { shape: string | null; colour: number[] }] => {
            const el = tr.querySelector('[data-swatch]');
            const c = el === null ? '' : getComputedStyle(el).backgroundColor;
            return [
              tr.querySelectorAll('td')[1]?.textContent.trim() ?? '',
              {
                shape: el?.getAttribute('data-shape') ?? null,
                colour: (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number),
              },
            ];
          }),
        ),
      );
      expect(
        ['rx0', 'rx1', 'tx0'].map((n) => swatches.get(n)?.shape),
        leg.engine,
      ).toEqual(['square', 'square', 'line']);

      const frame = net.locator('[data-chart-frame]');
      const plot = await plotOf(frame);
      const box = await frame.boundingBox();
      if (box === null) throw new Error('no box');
      const x = plotX(
        box.x,
        plot,
        Date.parse('2026-01-01T00:20:00.000Z'),
        Date.parse(from),
        Date.parse(to),
      );
      const slot = Math.round(plot.width / 4);
      /** The longest run of a series' colour at a share of the plot's height, around the sample. */
      const run = async (name: string, share: number): Promise<number> => {
        const img = decodePng(
          await page.screenshot({
            clip: {
              x: Math.round(x - slot / 2),
              y: Math.round(box.y + plot.y + plot.height * (1 - share)),
              width: slot,
              height: 1,
            },
          }),
        );
        const want = swatches.get(name)?.colour ?? [];
        let best = 0;
        let now = 0;
        for (let i = 0; i < img.w; i++) {
          const near = want.every((c, k) => Math.abs((img.px[i * 4 + k] ?? 0) - c) <= 24);
          now = near ? now + 1 : 0;
          best = Math.max(best, now);
        }
        return best;
      };
      await page.mouse.move(0, 0);
      await expect.poll(() => run('rx0', 1 / 2), { message: leg.engine }).toBeGreaterThan(5);
      expect(await run('rx1', 1 / 8), leg.engine).toBeGreaterThan(5);
      // tx0 is higher than both shares, and a line: nothing of it under its value.
      expect(await run('tx0', 1 / 2), leg.engine).toBe(0);
      expect(await run('tx0', 1 / 8), leg.engine).toBe(0);

      await page.mouse.move(x, box.y + plot.y + plot.height * 0.5);
      const tip = frame.locator('[data-chart-tooltip]');
      await expect(tip).toBeVisible();
      await expect(
        tip.locator('[data-row]').filter({ hasText: 'rx0' }).locator('[data-shape="square"]'),
      ).toHaveCount(1);
    }
  });
});

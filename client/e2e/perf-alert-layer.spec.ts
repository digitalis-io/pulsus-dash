/**
 * `perf:alert-layer` (#526 part B §4.4, report-only on shared hosts): a board line panel 3 840 CSS px
 * wide with 8 alert lines and 4 lanes of 200 hatched (pending) spans each. Every placement of the
 * alert layer is a `performance.measure('alert-layer')`; the viewport is resized 30 times (a new
 * summary each) and the p95 of the placements is reported against the 2 ms budget, never failing
 * the run. Chromium only.
 */
import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import type { PanelInput } from './boardApi.ts';
import { boardUrl, P99, panel, withBoard } from './inspectorBoards.ts';

const OVERLAYS = '**/api/dash/v1/alerting/boards/*/overlays?*';
const FROM = Date.UTC(2026, 10, 19, 12, 0);
const TO = Date.UTC(2026, 10, 19, 13, 0);
const BUDGET_MS = 2;

const PANELS: PanelInput[] = [
  { id: 'p1', title: 'p99 wide', text: P99, grid: [0, 0, 12, 9], vis: { kind: 'line' } },
];

function rules(): unknown[] {
  const step = (TO - FROM) / 400;
  return Array.from({ length: 8 }, (_, i) => ({
    uid: `r-${String(i)}`,
    kind: 'threshold',
    for: '5m',
    title: `rule ${String(i)}`,
    severity: 'SEV2',
    paused: false,
    condition: { type: 'threshold', ref: 'A', op: 'above', value: 0.5 + i * 0.05 },
    queryRefs: ['A'],
    panels: [{ panel: 'p1', refs: ['A'], link: { state: 'inSync' } }],
    state: 'pending',
    counts: { total: 1, firing: 0, silenced: 0, maintenance: 0, pending: 1, nodata: 0, error: 0 },
    problem: 'unknown',
    problemKeys: [],
    // 200 pending spans across the window (lanes 1–3; the rest fold into lane 4).
    spans: Array.from({ length: 200 }, (_, k) => ({
      from: FROM + (2 * k + (i % 2)) * step,
      to: FROM + (2 * k + (i % 2) + 1) * step,
      clipped: false,
      state: 'pending',
    })),
    steps: [],
    marks: [],
    truncated: false,
  }));
}

test.describe('perf:alert-layer (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  test('perf:alert-layer', async ({ page, request }, info) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 4100, height: 900 });
    await page.route(OVERLAYS, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ board: 'b', from: FROM, to: TO, rules: rules() }),
      });
    });
    await withBoard(
      page,
      request,
      'alerts perf',
      PANELS,
      (uid) => boardUrl(uid, FROM, TO),
      async () => {
        const p1 = panel(page, 'p1');
        await expect(p1.locator('[data-alert-layer]')).toHaveCount(1, { timeout: 30_000 });
        await page.evaluate(() => {
          performance.clearMeasures('alert-layer');
        });
        for (let k = 0; k < 30; k++) {
          await page.setViewportSize({ width: 4100 - (k % 2) * 8, height: 900 });
          await page.waitForTimeout(80);
        }
        const ms = await page.evaluate(() =>
          performance.getEntriesByName('alert-layer', 'measure').map((m) => m.duration),
        );
        const sorted = [...ms].sort((a, b) => a - b);
        const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? NaN;
        const width = Number(
          (await p1.locator('[data-chart-frame]').getAttribute('data-plot'))?.split(',')[2] ?? 0,
        );
        info.annotations.push({
          type: 'perf:alert-layer',
          description: `placements ${String(ms.length)}, p95 ${p95.toFixed(2)} ms (budget ${String(BUDGET_MS)} ms), plot ${String(width)} px`,
        });
        console.log(
          `perf:alert-layer placements=${String(ms.length)} p95=${p95.toFixed(2)}ms budget=${String(BUDGET_MS)}ms plot=${String(width)}px`,
        );
        // Report-only: the run proves the measure exists, not the budget (shared hosts).
        expect(ms.length).toBeGreaterThan(0);
      },
    );
  });
});

/**
 * `e2e:alert-drawer-burn` (#684 §5; ALR-011, issue AC 2): an SLO burn rule authored in the panel
 * drawer over its backtest, on the http-mode BFF, its Postgres and the PulsusDB fake (the
 * `burn-ratio` transcript answers C = A / B over any window: an error ratio with a large burst
 * and a small one every 6 hours).
 *
 * - The backtest reads the 7 d window and one lead before it (the 6 h rung of the Page preset).
 * - Factor 14.4 → 6 re-runs the backtest over the data held: the small bursts fire too, with 0
 *   backtest POSTs.
 * - The second long window 6h → 1d is longer than the lead held: one lead read, no window read.
 * - Save writes the rule; the drawer passes axe in both themes.
 *
 * Chromium only (`chromiumOnly`).
 */
import { expect, test, type Request } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { axeBothThemes, deleteRules, presetOwnerTeam, rulesTitled } from './alertAuthoring.ts';

const FROM = Date.UTC(2026, 0, 1, 0, 0);
const TO = Date.UTC(2026, 0, 1, 1, 0);
const WINDOW = `from=${encodeURIComponent(new Date(FROM).toISOString())}&to=${encodeURIComponent(new Date(TO).toISOString())}&refresh=off`;

/** A backtest chunk read (not the context): its body's from and to. */
function chunkRange(r: Request): { from: number; to: number } | null {
  if (r.method() !== 'POST' || !/\/alerting\/backtest$/.test(new URL(r.url()).pathname)) {
    return null;
  }
  const body = r.postDataJSON() as { from: number; to: number };
  return { from: body.from, to: body.to };
}

test.describe('e2e:alert-drawer-burn', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  test('SLO burn: lead, window edits without a read, save', async ({ page, request }) => {
    test.setTimeout(240_000);
    const title = `checkout burn ${crypto.randomUUID().slice(0, 8)}`;
    let board: string | null = null;
    const made: string[] = [];
    try {
      board = await createBoard(request, `Burn ${crypto.randomUUID()}`, [
        {
          id: 'p-1',
          title,
          text: '',
          grid: [0, 0, 8, 12],
          queries: [
            { ref: 'A', lang: 'promql', text: 'burn_errors_rate' },
            { ref: 'B', lang: 'promql', text: 'burn_requests_rate' },
            { ref: 'C', lang: 'expression', text: 'A / B' },
          ],
          vis: { kind: 'line' },
        },
      ]);
      const reads: { from: number; to: number }[] = [];
      let posts = 0;
      page.on('request', (r) => {
        if (r.method() === 'POST' && r.url().includes('/alerting/backtest')) posts++;
        const c = chunkRange(r);
        if (c !== null) reads.push(c);
      });
      await presetOwnerTeam(page);
      await page.goto(`/t/demo/board/${board}?${WINDOW}`);
      await page.locator('html[data-shell-ready="true"]').waitFor();
      const p = page.locator('[data-panel-id="p-1"]');
      await p.getByRole('button', { name: `Panel menu: ${title}` }).click();
      await page.getByRole('menuitem', { name: /^Add alert…/ }).click();
      const drawer = page.getByRole('dialog', { name: `New alert · ${title}` });
      await expect(drawer).toBeVisible();

      await drawer.getByRole('radio', { name: 'SLO burn' }).click();
      await expect(drawer.getByRole('textbox', { name: 'Factor 1' })).toHaveValue('14.4');
      const figures = drawer.locator('[data-backtest-figures]');
      await expect(figures).toHaveAttribute('data-fresh', 'current', { timeout: 60_000 });
      // The burn rule has no line and no handle.
      await expect(drawer.getByRole('slider', { name: 'Alert threshold' })).toHaveCount(0);
      // The window's reads of 6 h and the one of under an hour it is compared with (#814), then the
      // lead: the 6 h rung, one read ending 12 min of dropped points after the window's start, right before the window's.
      const HOUR = 3_600_000;
      const PAD = 12 * 60_000;
      await expect.poll(() => reads.filter((r) => r.to - r.from < HOUR).length).toBe(1);
      expect(reads).toHaveLength(29 + 1 + 1);
      const starts = [...new Set(reads.filter((r) => r.to - r.from > HOUR).map((r) => r.from))];
      starts.sort((a, b) => a - b);
      expect(starts.map((t) => (t - (starts[0] ?? 0)) / HOUR)).toEqual(
        Array.from({ length: 30 }, (_, k) => 6 * k),
      );
      const windowFrom = starts[1] ?? NaN;
      const leads = () => reads.filter((r) => r.to === windowFrom - 1 + PAD);
      expect(leads()).toEqual([{ from: windowFrom - 6 * HOUR, to: windowFrom - 1 + PAD }]);

      // Factor 14.4 → 6: the fake's smaller bursts fire too; nothing is read.
      const fired = async (): Promise<number> =>
        Number(/Would have fired · (\d+)/.exec((await figures.textContent()) ?? '')?.[1] ?? NaN);
      const lane = drawer.getByRole('table', { name: 'Alert lane' });
      const before = await fired();
      const laneBefore = await lane.textContent();
      expect(before).toBeGreaterThan(0);
      const postsBefore = posts;
      await drawer.getByRole('textbox', { name: 'Factor 1' }).fill('6');
      await expect.poll(fired).toBeGreaterThan(before);
      await expect(figures).toHaveAttribute('data-fresh', 'current');
      expect(await lane.textContent()).not.toBe(laneBefore);
      expect(posts - postsBefore).toBe(0);

      // The second long window 6h → 1d: the 1 d rung in four lead reads, no window read.
      const readsBefore = reads.length;
      await drawer.getByRole('textbox', { name: 'Long window 2' }).fill('1d');
      await expect.poll(() => reads.length).toBe(readsBefore + 4);
      expect(reads.slice(-4).map((r) => (windowFrom - r.from) / HOUR)).toEqual([24, 18, 12, 6]);
      await expect(figures).toHaveAttribute('data-fresh', 'current', { timeout: 60_000 });
      await expect.poll(fired).toBeGreaterThan(0);
      expect(reads).toHaveLength(readsBefore + 4);

      await axeBothThemes(page);
      await drawer.getByRole('button', { name: /^Save rule/ }).click();
      await expect(drawer).toBeHidden();
      const rules = await rulesTitled(request, title);
      made.push(...rules.map((r) => r.uid));
      expect(rules).toHaveLength(1);
      expect(rules[0]?.spec.kind).toBe('sloBurn');
      expect(rules[0]?.spec.condition.windows).toEqual([
        { long: '1h', short: '5m', factor: 6 },
        { long: '1d', short: '30m', factor: 6 },
      ]);
      // The panel's rule list shows its chip.
      await p.getByRole('button', { name: `Panel menu: ${title}` }).click();
      await page.getByRole('menuitem', { name: 'Alerts (1)' }).click();
      const list = page.getByRole('dialog', { name: `Alerts: ${title}` });
      await expect(list).toContainText(/burn 6× 1h\/5m, 6× 1d\/30m/);
    } finally {
      await deleteRules(request, made);
      await deleteBoard(request, board);
    }
  });
});

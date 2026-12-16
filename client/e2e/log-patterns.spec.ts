/**
 * `e2e:log-patterns` (T26 §10; T26-040, T26-041, T26-045 to T26-047, T26-051; #376; Chromium): a
 * board Logs panel of `{app="checkout"}` over 2026-11-19 12:00–13:00 against the PulsusDB fake
 * through the http-mode BFF. Show › Patterns (from the keyboard) sends one patterns body for the 7
 * days earlier baseline; the timeout template is NEW with its count and its sparkline flat at the
 * base before its spike; Lines and back sends nothing; Baseline › Previous window sends a second
 * body; a board saved in Patterns with the previous window opens so. The loaded source (#377): a
 * query with a pipeline sends a second body with the loaded lines' templates, and NEW marks the one
 * the baseline lacks; over 10⁶ held lines in the log harness the scan runs in slices (the longest
 * frame gap under 250 ms) and the status calls are ≥ 2 s apart.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { openBench } from './logStreamBench.ts';

/** 2026-11-19 12:00–13:00 UTC: the window of the patterns transcripts. */
const FROM = 1795089600000;
const TO = 1795093200000;
const PATTERNS = '/api/dash/v1/query/logql/patterns';

interface Body {
  query: string;
  from: number;
  to: number;
  baseline: string;
  templates?: string[];
}

function boardUrl(uid: string): string {
  const e = (ms: number) => encodeURIComponent(new Date(ms).toISOString());
  return `/t/demo/board/${uid}?from=${e(FROM)}&to=${e(TO)}&refresh=off`;
}

/** The page's patterns request bodies, in order. */
function bodies(page: Page): Body[] {
  const out: Body[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === PATTERNS) {
      out.push(r.postDataJSON() as Body);
    }
  });
  return out;
}

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });
const patternRows = (p: Locator): Locator => p.locator('[data-pattern-row]');
const row = (p: Locator, template: string): Locator =>
  p.locator(`[data-pattern-row][title="${template}"]`);

const A = 'timeout calling payments after <_>';

test.describe('e2e:log-patterns (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1600, height: 900 } });

  test('e2e:log-patterns board', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    const uid = await createBoard(request, `LP ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Checkout',
        text: '{app="checkout"}',
        grid: [0, 0, 12, 10],
        lang: 'logql',
        vis: { kind: 'logs' },
      },
    ]);
    try {
      const b = bodies(page);
      await page.goto(boardUrl(uid));
      await page.locator('html[data-shell-ready="true"]').waitFor();
      const p = panel(page, 'Checkout');
      await expect(p.locator('[data-log-row]')).toHaveCount(3);
      expect(b).toHaveLength(0);

      // Show › Patterns from the keyboard: the toggle group's arrow key moves its one tab stop,
      // Space selects.
      const show = p.getByRole('radiogroup', { name: 'Show' });
      await show.getByRole('radio', { name: 'Lines' }).focus();
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Space');
      await expect(show.getByRole('radio', { name: 'Patterns' })).toBeChecked();
      await expect(patternRows(p)).toHaveCount(3);
      expect(b).toEqual([{ query: '{app="checkout"}', from: FROM, to: TO, baseline: '7d' }]);
      const first = patternRows(p).first();
      await expect(first).toHaveAttribute('title', A);
      await expect(first).toHaveText(
        'NEW, absent from the baseline. 1,832 lines. timeout calling payments after <_>',
      );
      await expect(row(p, 'GET <_> <_> <_>').locator('[data-pattern-new]')).toHaveCount(0);
      await expect(row(p, 'user=<_> logged in').locator('[data-pattern-new]')).toHaveCount(0);
      // The sparkline is flat at the base (y 15) for bins 0–21, before the spike.
      const d = await first.locator('svg [data-spark-line]').getAttribute('d');
      const ys = (d ?? '')
        .slice(1)
        .split('L')
        .map((pt) => Number(pt.split(' ')[1]));
      expect(ys).toHaveLength(60);
      expect(ys.slice(0, 22)).toEqual(Array.from({ length: 22 }, () => 15));
      expect(ys[22]).toBeLessThan(15);

      // Lines and back: nothing is sent.
      await show.getByRole('radio', { name: 'Lines' }).click();
      await expect(p.locator('[data-log-row]').first()).toBeVisible();
      await show.getByRole('radio', { name: 'Patterns' }).click();
      await expect(patternRows(p)).toHaveCount(3);
      expect(b).toHaveLength(1);

      // Baseline › Previous window: a second body; the timeout template is still NEW.
      await p.getByRole('button', { name: /Baseline/ }).click();
      await page.getByRole('option', { name: 'Previous window' }).click();
      await expect(p.locator('[data-pattern-summary]')).toContainText(
        'baseline the previous window',
      );
      expect(b.map((x) => x.baseline)).toEqual(['7d', 'prev']);
      await expect(patternRows(p).first().locator('[data-pattern-new]')).toHaveCount(1);
    } finally {
      await deleteBoard(request, uid);
    }
  });

  test('e2e:log-patterns saved', async ({ page, request }, info) => {
    test.setTimeout(90_000);
    const uid = await createBoard(request, `LPS ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Saved',
        text: '{app="checkout"}',
        grid: [0, 0, 12, 10],
        lang: 'logql',
        vis: { kind: 'logs', options: { mode: 'patterns', patternBaseline: 'prev' } },
      },
    ]);
    try {
      const b = bodies(page);
      await page.goto(boardUrl(uid));
      await page.locator('html[data-shell-ready="true"]').waitFor();
      const p = panel(page, 'Saved');
      await expect(
        p.getByRole('radiogroup', { name: 'Show' }).getByRole('radio', { name: 'Patterns' }),
      ).toBeChecked();
      await expect(patternRows(p)).toHaveCount(3);
      expect(b[0]?.baseline).toBe('prev');
      await expect(p.getByRole('button', { name: /Baseline/ })).toContainText('Previous window');
    } finally {
      await deleteBoard(request, uid);
    }
  });
});

test.describe('e2e:log-patterns (fake, pipeline)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1600, height: 900 } });

  test('e2e:log-patterns pipeline', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    const query = '{app="checkout"} |= "payments"';
    const uid = await createBoard(request, `LPP ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Payments',
        text: query,
        grid: [0, 0, 12, 10],
        lang: 'logql',
        vis: { kind: 'logs' },
      },
    ]);
    try {
      const b = bodies(page);
      await page.goto(boardUrl(uid));
      await page.locator('html[data-shell-ready="true"]').waitFor();
      const p = panel(page, 'Payments');
      await expect(p.locator('[data-log-row]')).toHaveCount(2);
      const show = p.getByRole('radiogroup', { name: 'Show' });
      await show.getByRole('radio', { name: 'Patterns' }).click();
      await expect(p.locator('[data-pattern-summary]')).toHaveText(
        '1 pattern · 1 new · baseline 7 days earlier · from 2 loaded lines',
      );
      await expect(patternRows(p)).toHaveCount(1);
      await expect(row(p, A).locator('[data-pattern-new]')).toHaveCount(1);
      expect(b).toEqual([
        { query, from: FROM, to: TO, baseline: '7d' },
        { query, from: FROM, to: TO, baseline: '7d', templates: [A] },
      ]);
    } finally {
      await deleteBoard(request, uid);
    }
  });
});

interface StatusCall {
  readonly at: number;
  readonly size: number;
}

test('e2e:log-patterns loaded 10⁶', async ({ page }) => {
  test.setTimeout(360_000);
  await openBench(page, { latencyMs: 0, page: 'log-patterns-loaded' }, 240_000);
  // The frame gaps from the first frame that shows the patterns list: the scan, not the switch.
  await page.evaluate(() => {
    const w = window as unknown as { __gap: number; __gapStop: boolean };
    w.__gap = 0;
    w.__gapStop = false;
    let last: number | null = null;
    const tick = (now: number) => {
      const shown = document.querySelector('[data-log-patterns]') !== null;
      if (shown && last !== null) w.__gap = Math.max(w.__gap, now - last);
      last = shown ? now : null;
      if (!w.__gapStop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  // Show › Patterns from the keyboard.
  const show = page.getByRole('radiogroup', { name: 'Show' });
  await show.getByRole('radio', { name: 'Lines' }).focus();
  await page.keyboard.press('ArrowRight');
  const t0 = await page.evaluate(() => performance.now());
  await page.keyboard.press('Space');
  const summary = page.locator('[data-pattern-summary]');
  await expect(summary).toContainText('from 1,000,000 loaded lines', { timeout: 120_000 });
  const scanMs = (await page.evaluate(() => performance.now())) - t0;
  await expect(summary).toHaveText(
    '240 patterns · 40 new · baseline 7 days earlier · from 1,000,000 loaded lines',
    { timeout: 30_000 },
  );
  const gap = await page.evaluate(() => {
    const w = window as unknown as { __gap: number; __gapStop: boolean };
    w.__gapStop = true;
    return w.__gap;
  });
  test
    .info()
    .annotations.push(
      { type: 'patterns scan of 10⁶ lines (ms)', description: scanMs.toFixed(0) },
      { type: 'longest frame gap while scanning (ms)', description: gap.toFixed(1) },
    );
  expect(gap, 'the scan runs in slices').toBeLessThan(250);
  const calls = await page.evaluate(
    () => (window as unknown as { __patternStatusCalls?: StatusCall[] }).__patternStatusCalls ?? [],
  );
  expect(calls.map((c) => c.size)).toEqual([200, 40]);
  expect((calls[1]?.at ?? 0) - (calls[0]?.at ?? 0)).toBeGreaterThanOrEqual(2000);

  // The rows, by scrolling the region: Care puts the 40 NEW first.
  const region = page.getByRole('region', { name: 'Log patterns' });
  const at = (n: number): Locator =>
    region.locator(`[data-pattern-row][aria-posinset="${String(n)}"]`);
  const scrollTo = (top: number) =>
    region.evaluate((el, y) => {
      el.scrollTop = y;
    }, top);
  await expect(at(1).locator('[data-pattern-new]')).toHaveCount(1);
  await scrollTo(30 * 24);
  await expect(at(40).locator('[data-pattern-new]')).toHaveCount(1);
  await expect(at(41)).toHaveCount(1);
  await expect(at(41).locator('[data-pattern-new]')).toHaveCount(0);
  await scrollTo(1e6);
  await expect(at(240)).toHaveCount(1);
  await expect(at(240).locator('[data-pattern-new]')).toHaveCount(0);
});

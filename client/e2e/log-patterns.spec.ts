/**
 * `e2e:log-patterns` (T26 §10; T26-040, T26-041, T26-045 to T26-047, T26-051; #376; Chromium): a
 * board Logs panel of `{app="checkout"}` over 2026-11-19 12:00–13:00 against the PulsusDB fake
 * through the http-mode BFF. Show › Patterns (from the keyboard) sends one patterns body for the 7
 * days earlier baseline; the timeout template is NEW with its count and its sparkline flat at the
 * base before its spike; Lines and back sends nothing; Baseline › Previous window sends a second
 * body; a board saved in Patterns with the previous window opens so. The loaded source and its
 * 10⁶-line leg are #377's.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';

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

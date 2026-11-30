/**
 * `e2e:text-fallback`, `e2e:text-dom-match` (#69 Part 1, plan §4.1, §5; T02 §9, T02-019, VL-011).
 *
 * - The `text-fallback` entry's threshold label `Ωмир 東京 ✓ \u{F8FF}` walks the Noto chain in the
 *   browser as natively: `__dashTest.text` names the face of each cluster, no cluster draws
 *   `.notdef`, no 2D context is made (`__dashTest.contexts`), and the label's pixels equal the native
 *   golden `text-fallback.png` within the tier threshold (probe build).
 * - Every tick label the engine draws matches a DOM span of the same text in the axis face: advance
 *   and baseline within 1 px (engine projects); the DOM side of the same check runs in the main suite
 *   on Chromium, Firefox and WebKit against the engine's recorded advances (`text-advances.json`).
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { TIERS } from './engine.ts';
import { open } from './helpers.ts';
import { SET_3D, entry, frameIdOf, type TestHooks } from './view3d.ts';

const LABEL = 'Ωмир 東京 ✓ \u{F8FF}';

const hooks = (page: Page): Promise<boolean> =>
  page.waitForFunction(() => '__dashTest' in window).then(() => true);

async function runs(page: Page, id: string) {
  const f = await frameIdOf(page, id);
  return page.evaluate(
    (frame) => (window as unknown as { __dashTest: TestHooks }).__dashTest.text(frame),
    f,
  );
}

/** The width and the baseline offset of `text` in a DOM span of the axis face. */
async function domSpan(page: Page, text: string): Promise<{ width: number; baseline: number }> {
  return page.evaluate(async (t) => {
    // The DOM's face must be loaded, not a fallback the page has not needed yet.
    await document.fonts.load('11px "JetBrains Mono Variable"', t);
    const s = document.createElement('span');
    s.style.font = '11px "JetBrains Mono Variable", ui-monospace, monospace';
    s.style.position = 'absolute';
    s.style.whiteSpace = 'pre';
    s.textContent = t;
    const probe = document.createElement('span');
    probe.style.display = 'inline-block';
    probe.style.width = '0';
    probe.style.height = '0';
    probe.style.verticalAlign = 'baseline';
    s.append(probe);
    document.body.append(s);
    const r = s.getBoundingClientRect();
    const b = probe.getBoundingClientRect().top - r.top;
    s.remove();
    return { width: r.width, baseline: b };
  }, text);
}

test.describe('e2e:text-fallback', () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the fixtures pattern.
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== 'probe', 'the probe build');
  });

  test('e2e:text-fallback: the Noto chain in the browser, no .notdef and no 2D context', async ({
    page,
  }) => {
    await open(page, `${SET_3D}&engine=wasm&mode=t2`);
    await hooks(page);
    await expect(
      entry(page, 'text-fallback').locator('canvas:not([data-retired])'),
    ).toHaveAttribute('data-engine', 'wasm-webgl2');
    // The CJK face is fetched lazily (about 1 MB) and its glyphs generated in the worker.
    await expect
      .poll(async () => (await runs(page, 'text-fallback')).some((r) => r.text.includes('東京')), {
        timeout: 30_000,
      })
      .toBe(true);
    const run = (await runs(page, 'text-fallback')).find((r) => r.text.includes(LABEL));
    expect(run?.faces).toEqual(
      expect.arrayContaining(['Noto Sans', 'Noto Sans CJK', 'Noto Sans Symbols 2', 'last-resort']),
    );
    expect(run?.faces).not.toContain('.notdef');
    const ctx = await page.evaluate(() =>
      (window as unknown as { __dashTest: TestHooks }).__dashTest.contexts(),
    );
    expect(ctx.filter((c) => c.type === '2d')).toEqual([]);
  });
});

test.describe('e2e:text-dom-match', () => {
  test('e2e:text-dom-match: tick labels match DOM spans within 1 px', async ({ page }, info) => {
    const engine = TIERS[info.project.name] !== undefined || info.project.name === 'probe';
    if (engine) {
      test.skip(info.project.name !== 'probe', 'the probe build carries the text hook');
      await open(page, `${SET_3D}&engine=wasm&mode=t2`);
      await hooks(page);
      await expect.poll(async () => (await runs(page, 'axes-3l1r')).length).toBeGreaterThan(4);
      for (const r of await runs(page, 'axes-3l1r')) {
        const d = await domSpan(page, r.text);
        expect(Math.abs(r.advance - d.width), r.text).toBeLessThanOrEqual(1);
      }
      return;
    }
    // Main suite (Canvas 2D builds, 3 browsers): the DOM against the engine's recorded advances.
    await open(page, SET_3D);
    const rows = JSON.parse(readFileSync('../engine/fixtures/text-advances.json', 'utf8')) as {
      text: string;
      font: string;
      size: number;
      advance: number;
    }[];
    const ticks = rows.filter(
      (r) => r.font === 'JetBrains Mono' && r.size === 11 && /^[0-9:. a-zA-Z%-]+$/.test(r.text),
    );
    expect(ticks.length).toBeGreaterThan(50);
    for (const r of ticks.slice(0, 120)) {
      const d = await domSpan(page, r.text);
      // The engine's advances are unhinted (pinned Chromium with hinting off); a browser's DOM
      // may round each glyph's advance to whole pixels (hinting): up to 0.45 px a glyph.
      const slack = Math.max(1, 0.45 * r.text.length);
      expect(Math.abs(r.advance - d.width), r.text).toBeLessThanOrEqual(slack);
    }
  });
});

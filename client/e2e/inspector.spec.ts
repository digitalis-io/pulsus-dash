/**
 * The Inspector, the shared selection, the Esc ladder and pivots (T25 §10, plan #192 §5) against the
 * PulsusDB fake through the http-mode BFF. The boards are created through the boards API on the
 * windows of the `inspector-*` transcripts (2026-11-19 UTC): "inspector kinds" on 12:44–13:44
 * (fixture P's p99, the bucket heatmap, the checkout log lines), "inspector selection" and
 * "inspector logs" on 12:00–15:00 (two series, two log streams, a heatmap in 15 s columns).
 */
import { expect, test, type Page } from '@playwright/test';
import { colour } from '../src/styles/tokens.ts';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { decodePng } from './png.ts';
import { fakeRequests } from './fake.ts';
import {
  KINDS,
  K_FROM,
  K_TO,
  LOGS_BOARD,
  P99,
  P_T,
  SELECTION,
  S_FROM,
  S_TO,
  aside,
  boardUrl,
  clickAt,
  current,
  e,
  heading,
  inspectP,
  iso,
  panel,
  plotPoint,
  sheetSettled,
  withBoard,
} from './inspectorBoards.ts';

/** The time from the gesture to the first frame with the sheet in the DOM, in the page. */
async function armOpenTimer(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __inspectMs: number | null };
    w.__inspectMs = null;
    let t0 = 0;
    const start = (): void => {
      t0 = performance.now();
    };
    document.addEventListener('pointerup', start, { capture: true, once: true });
    document.addEventListener('keydown', start, { capture: true, once: true });
    const mo = new MutationObserver(() => {
      if (document.querySelector('[data-inspector]') === null || t0 === 0) return;
      mo.disconnect();
      requestAnimationFrame(() => {
        w.__inspectMs = performance.now() - t0;
      });
    });
    mo.observe(document.body, { childList: true, subtree: true });
  });
}

async function openMs(page: Page): Promise<number> {
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { __inspectMs: number | null }).__inspectMs),
    )
    .not.toBeNull();
  return page.evaluate(() => (window as unknown as { __inspectMs: number }).__inspectMs);
}

test.describe('e2e:inspector (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  test('e2e:inspector-open', async ({ page, request, browserName }) => {
    test.setTimeout(120_000);
    // Wide enough that the right-hand column's plots start left of the open 720 px sheet (#317).
    await page.setViewportSize({ width: 2400, height: 900 });
    await withBoard(
      page,
      request,
      'inspector kinds',
      KINDS,
      (u) => boardUrl(u, K_FROM, K_TO),
      async () => {
        // p1 line, by pointer: within 250 ms and a frame; the origin is outlined.
        await armOpenTimer(page);
        await inspectP(page);
        // The budget is measured on Chromium (as the other benches); every engine still opens.
        const ms = await openMs(page);
        if (browserName === 'chromium') expect(ms).toBeLessThan(250 + 50);
        await expect(current(page).locator('[data-inspector-value]')).toContainText('2.84');
        await expect(panel(page, 'p1')).toHaveAttribute('data-inspector-origin', '');
        // p2 bars, p3 heatmap: a click inspects them.
        // The right-hand column, its left part clear of the open sheet (it floats over the content).
        await clickAt(page, await plotPoint(page, 'p2', K_FROM + 600_000, 0.97, K_FROM, K_TO));
        await expect(heading(page)).toHaveText('p99 bars');
        await expect(panel(page, 'p2')).toHaveAttribute('data-inspector-origin', '');
        await clickAt(page, await plotPoint(page, 'p3', P_T, 0.5, K_FROM, K_TO));
        await expect(heading(page)).toHaveText('latency buckets');
        await expect(aside(page)).toContainText('Range');
        // p4 stat: P99's series draw a tile grid (#468), each tile its own button; a click on the
        // first tile (its left part, clear of the open sheet) inspects that tile (T22-007).
        await panel(page, 'p4')
          .locator('[data-stat-tile]')
          .first()
          .click({ position: { x: 24, y: 24 } });
        await expect(heading(page)).toHaveText('p99 now');
        await expect(panel(page, 'p4')).toHaveAttribute('data-inspector-origin', '');
        // p5 logs: a row click.
        // A panel runs once it is on screen (T07-012).
        await panel(page, 'p5').scrollIntoViewIfNeeded();
        const row = panel(page, 'p5').locator('[data-log-row]').first();
        await row.click();
        await expect(heading(page)).toHaveText('checkout logs');
        await expect(current(page).locator('[data-inspector-value]')).toHaveText(
          'order accepted, items=3',
        );
        // Keyboard: Enter on p1's crosshair inspects and focuses the heading.
        const slider = panel(page, 'p1').getByRole('slider');
        await slider.scrollIntoViewIfNeeded();
        // The refined data (#304: a cold view may paint a coarse fill first).
        await expect(panel(page, 'p1')).toHaveAttribute('data-rank', '1');
        await slider.focus();
        await page.keyboard.press('End');
        // The crosshair is shown (the idle text goes), at the last sample.
        await expect(slider).not.toHaveAttribute(
          'aria-valuetext',
          'Use the arrow keys to read values',
        );
        await expect(slider).toHaveAttribute('aria-valuenow', String(K_TO));
        await page.keyboard.press('Enter');
        await expect(heading(page)).toHaveText('p99 latency');
        await expect(heading(page)).toBeFocused();
      },
    );

    // Explore › Metrics: no Explore chip.
    await page.goto(
      `/t/demo/explore/metrics?from=${e(iso(K_FROM))}&to=${e(iso(K_TO))}&refresh=off&q=${e(P99)}&vis=line`,
    );
    const frame = page.locator('[data-chart-frame][data-frame-ready="true"]');
    await frame.waitFor();
    // The result is drawn: its three series are in the table.
    await expect(page.getByRole('table').getByRole('row')).toHaveCount(4);
    await expect(frame.locator('canvas')).toHaveAttribute('aria-label', /3 series/);
    // Explore's chart plans the samples' 15 s grid (#303); a click off a sample's step selects
    // nothing (T25 §4.2), so the pixels next to 13:41:30 are tried too (an engine may round the
    // pointer to a whole pixel).
    await expect(async () => {
      const box = await frame.boundingBox();
      const [px = 0, py = 0, pw = 0, ph = 0] =
        (await frame.getAttribute('data-plot'))?.split(',').map(Number) ?? [];
      if (box === null) throw new Error('no Explore chart');
      const x = Math.round(box.x + px + ((P_T - K_FROM) / (K_TO - K_FROM)) * pw);
      for (const dx of [0, 1, -1, 2, -2]) {
        await page.mouse.click(x + dx, box.y + py + 0.12 * ph);
        if ((await aside(page).count()) > 0) break;
      }
      await expect(heading(page)).toHaveText('Query result', { timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    await expect(heading(page)).toHaveText('Query result');
    await expect(current(page).locator('[data-pivot="explore"]')).toHaveCount(0);
    await expect(current(page).locator('[data-pivot="logs"]')).toHaveAttribute(
      'href',
      /explore\/logs/,
    );

    // Explore › Logs: a row click.
    await page.goto(
      `/t/demo/explore/logs?from=${e(iso(K_FROM))}&to=${e(iso(K_TO))}&refresh=off&q=${e('{service_name="checkout"}')}`,
    );
    const first = page.locator('[data-log-row]').first();
    await first.click();
    await expect(heading(page)).toHaveText('Log lines');
    await expect(current(page).locator('[data-pivot="explore"]')).toHaveCount(0);
  });

  test('e2e:inspector-accent', async ({ page, request }) => {
    // Owner decision 2026-12-01 (T25 §4.4): the sheet takes the inspected line's level colour
    // (its band, tint and solid chip), and a series point takes the series colour.
    await withBoard(
      page,
      request,
      'inspector kinds',
      KINDS,
      (u) => boardUrl(u, K_FROM, K_TO),
      async () => {
        await panel(page, 'p5').scrollIntoViewIfNeeded();
        const row = panel(page, 'p5').locator('[data-log-row]').first();
        const level = (await row.getAttribute('data-level')) ?? '';
        await row.click();
        await expect(heading(page)).toHaveText('checkout logs');
        const layer = current(page);
        await expect(layer).toHaveAttribute('data-accent', level === 'unknown' ? 'none' : 'level');
        const accent = await layer.evaluate((el) =>
          getComputedStyle(el).getPropertyValue('--ins-accent').trim(),
        );
        const root = await page.evaluate(() => {
          const cs = getComputedStyle(document.documentElement);
          return { accent: cs.getPropertyValue('--accent').trim() };
        });
        if (level !== 'unknown' && level !== 'debug') {
          // The level's colour, not the accent: the accent classes win over the layer's default.
          expect(accent).not.toBe(root.accent);
          const chip = layer.locator('[data-accent-chip]');
          await expect(chip).toBeVisible();
          expect(await chip.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(
            await layer.evaluate((el) => {
              const probe = document.createElement('span');
              probe.style.color = 'var(--accent)';
              el.append(probe);
              const c = getComputedStyle(probe).color;
              probe.remove();
              return c;
            }),
          );
        }
      },
    );
  });

  test('e2e:inspector-sections, e2e:inspector-pivot-nav', async ({ page, request, context }) => {
    test.setTimeout(120_000);
    await withBoard(
      page,
      request,
      'inspector kinds',
      KINDS,
      (u) => boardUrl(u, K_FROM, K_TO),
      async () => {
        await inspectP(page);
        const sections = await aside(page)
          .locator('[data-inspector-content]:not([data-leaving]) [data-section]')
          .evaluateAll((els) => els.map((el) => el.getAttribute('data-section')));
        expect(sections).toEqual([
          'header',
          'value',
          'details',
          'labels',
          'pivots',
          'query',
          'actions',
        ]);
        // Explore, Logs and a Label filter chip per label pair (job, quantile; #193).
        await expect(current(page).locator('a[data-pivot]')).toHaveCount(4);
        await expect(current(page).locator('a[data-pivot="labelFilter"]')).toHaveText([
          'job=shop/checkout',
          'quantile=0.99',
        ]);
        await expect(current(page).locator('[data-pivot][aria-disabled="true"]')).toHaveCount(3);
        for (const reason of [
          'Traces are not available yet',
          'Profiles are not available yet',
          'The entity catalogue is not available yet',
        ]) {
          await expect(current(page).getByText(reason)).toBeVisible();
        }
        await expect(current(page).locator('[data-action][aria-disabled="true"]')).toHaveCount(2);
        const boardUrlNow = page.url();
        const logs = current(page).locator('a[data-pivot="logs"]');
        const href = (await logs.getAttribute('href')) ?? '';
        const u = new URL(href, 'http://x');
        expect(u.pathname).toMatch(/\/explore\/logs$/);
        expect(u.searchParams.get('from')).toBe('2026-11-19T13:40:30.000Z');
        expect(u.searchParams.get('to')).toBe('2026-11-19T13:42:30.000Z');
        expect(u.searchParams.get('q')).toBe('{service_name="checkout"}');
        // Plain click navigates in place; Back restores the board.
        await logs.click();
        await expect(page).toHaveURL(/\/explore\/logs\?/);
        await page.goBack();
        await expect(page).toHaveURL(boardUrlNow);
        // Shift-click navigates in place too.
        await inspectP(page);
        await current(page)
          .locator('a[data-pivot="logs"]')
          .click({ modifiers: ['Shift'] });
        await expect(page).toHaveURL(/\/explore\/logs\?/);
        await page.goBack();
        // Ctrl-click opens a new page with the same href.
        await inspectP(page);
        const opened = context.waitForEvent('page');
        await current(page)
          .locator('a[data-pivot="logs"]')
          .click({ modifiers: ['ControlOrMeta'] });
        const other = await opened;
        await other.waitForLoadState('domcontentloaded');
        expect(new URL(other.url()).pathname + new URL(other.url()).search).toBe(href);
        await other.close();
        await expect(page).toHaveURL(boardUrlNow);
      },
    );
  });

  test('e2e:inspector-escape', async ({ page, request }) => {
    test.setTimeout(120_000);
    await withBoard(
      page,
      request,
      'inspector kinds',
      KINDS,
      (u) => boardUrl(u, K_FROM, K_TO),
      async () => {
        const slider = panel(page, 'p1').getByRole('slider');
        const frame = panel(page, 'p1').locator('[data-chart-frame]');
        await frame.locator('[data-frame-ready="true"]').or(frame).first().waitFor();
        // The refined data (#304: a cold view paints a coarse fill first; the refine resets the
        // crosshair, as any new data does).
        await expect(panel(page, 'p1')).toHaveAttribute('data-rank', '1');
        await slider.focus();
        await page.keyboard.press('End');
        await expect(slider).not.toHaveAttribute(
          'aria-valuetext',
          'Use the arrow keys to read values',
        );
        // 15 s samples: 13:44 back to 13:41:30, one step at a time (WebKit drops a key pressed
        // before the previous one has moved the crosshair).
        for (let i = 1; i <= 10; i++) {
          await page.keyboard.press('ArrowLeft');
          await expect(slider).toHaveAttribute('aria-valuenow', String(K_TO - i * 15_000));
        }
        await expect(slider).toHaveAttribute('aria-valuenow', String(P_T));
        await page.keyboard.press('Enter');
        await expect(heading(page)).toBeFocused();
        // Back on the slider with the crosshair shown.
        await slider.focus();
        await page.keyboard.press('ArrowRight');
        await expect(slider).not.toHaveAttribute(
          'aria-valuetext',
          'Use the arrow keys to read values',
        );
        // Esc 1: the crosshair goes; the Inspector stays.
        await page.keyboard.press('Escape');
        await expect(slider).toHaveAttribute('aria-valuetext', 'Use the arrow keys to read values');
        await expect(aside(page)).toBeVisible();
        // Tab from the heading lands on Collapse.
        await heading(page).focus();
        await page.keyboard.press('Tab');
        await expect(aside(page).getByRole('button', { name: 'Collapse Inspector' })).toBeFocused();
        // Esc 2: the selection clears.
        await page.keyboard.press('Escape');
        await expect(frame).toHaveAttribute('data-selection-keys', '');
        await expect(aside(page)).toBeVisible();
        // Esc 3: the Inspector closes; focus returns to the slider.
        await page.keyboard.press('Escape');
        await expect(page.locator('[data-inspector]')).toHaveCount(0);
        await expect(slider).toBeFocused();
        // With the panel editor open, Esc closes only the editor.
        await inspectP(page);
        // By keyboard: the 720 px sheet (#317) floats over the panel's menu button.
        await panel(page, 'p1').getByRole('button', { name: 'Panel menu: p99 latency' }).focus();
        await page.keyboard.press('Enter');
        await page.getByRole('menuitem', { name: 'Edit panel' }).focus();
        await page.keyboard.press('Enter');
        const editor = page.getByRole('dialog', { name: 'Edit panel' });
        await expect(editor).toBeVisible();
        await editor.getByRole('textbox', { name: 'Title' }).focus();
        await page.keyboard.press('Escape');
        await expect(editor).toBeHidden();
        await expect(page.locator('[data-inspector]:not([data-closing])')).toHaveCount(1);
        await expect(frame).not.toHaveAttribute('data-selection-keys', '');
      },
    );
  });

  test('e2e:inspector-keyboard', async ({ page, request }) => {
    test.setTimeout(120_000);
    await withBoard(
      page,
      request,
      'inspector kinds',
      KINDS,
      (u) => boardUrl(u, K_FROM, K_TO),
      async () => {
        // A panel runs once it is on screen (T07-012).
        await panel(page, 'p5').scrollIntoViewIfNeeded();
        const scroller = panel(page, 'p5').locator('[data-log-scroller]');
        await expect(panel(page, 'p5').locator('[data-log-row]')).toHaveCount(4);
        await scroller.focus();
        await page.keyboard.press('Enter');
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await expect(heading(page)).toHaveText('checkout logs');
        await expect(heading(page)).toBeFocused();
        await expect(
          current(page).locator('[data-fact]').filter({ hasText: 'Time' }).first(),
        ).toHaveText('Time1795095725250000000 ns');
        const names: string[] = [];
        for (let i = 0; i < 12; i++) {
          await page.keyboard.press('Tab');
          names.push(
            await page.evaluate(() => {
              const a = document.activeElement;
              return a?.getAttribute('aria-label') ?? a?.textContent.trim() ?? '';
            }),
          );
        }
        expect(names).toEqual([
          'Collapse Inspector',
          'Close Inspector',
          'Copy value',
          'Explore',
          'Logs ±1 min',
          'Filter Explore by service_name=checkout',
          'Traces',
          'Profiles',
          'Entity',
          'Copy query',
          'Edit query',
          'Pin',
        ]);
        for (const [id, reason] of [
          ['traces', 'Traces are not available yet'],
          ['profiles', 'Profiles are not available yet'],
          ['entity', 'The entity catalogue is not available yet'],
        ] as const) {
          const chip = current(page).locator(`[data-pivot="${id}"]`);
          const described = await chip.getAttribute('aria-describedby');
          await expect(page.locator(`[id="${described ?? ''}"]`)).toContainText(reason);
        }
        await expect(page.locator('[data-inspector-live]')).toHaveText(
          'Inspector: checkout logs, warning log line at 13:42:05',
        );
      },
    );
  });

  test('e2e:selection-sources', async ({ page, request, browserName }) => {
    test.setTimeout(90_000);
    await withBoard(
      page,
      request,
      'inspector selection',
      SELECTION,
      (u) => boardUrl(u, S_FROM, S_TO),
      async () => {
        const b = panel(page, 'b').locator('[data-chart-frame]');
        await expect(panel(page, 'b').locator('[data-frame-ready="true"]')).toHaveCount(1);
        const none = await b.screenshot();
        const toggle = panel(page, 'a').getByRole('button', {
          name: /^Select inspector_two\{series="k1"\}/,
        });
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-pressed', 'true');
        const keys = await panel(page, 'a')
          .locator('[data-chart-frame]')
          .getAttribute('data-selection-keys');
        expect(keys).not.toBe('');
        await expect(b).toHaveAttribute('data-selection-keys', keys ?? '');
        await expect(page.locator('[data-inspector]')).toHaveCount(0);
        await page.evaluate(
          () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
        );
        const selected = await b.screenshot();
        expect(selected.equals(none)).toBe(false);
        if (browserName === 'chromium') await expect(b).toHaveScreenshot('selection-b.png');
        await toggle.click();
        await expect(b).toHaveAttribute('data-selection-keys', '');
        await page.evaluate(
          () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
        );
        if (browserName === 'chromium') await expect(b).toHaveScreenshot('selection-none.png');
      },
    );
  });

  // Plan #68 C2c2 S8: the same source on engine line frames (`playwright.engine.config.ts`,
  // lavapipe; the engine is the default by ADR-0031, `mode=t2` picks WebGL2): every panel holding
  // the key highlights it on the next frame (its pixels change and show `focus`), "none" restores
  // each panel exactly.
  test('e2e:selection-sources (engine)', async ({ page, request }, info) => {
    test.skip(info.project.name !== 'lavapipe', 'the engine leg runs on lavapipe');
    test.setTimeout(120_000);
    await withBoard(
      page,
      request,
      'inspector selection engine',
      SELECTION,
      (u) => boardUrl(u, S_FROM, S_TO, '&engine=wasm&mode=t2'),
      async () => {
        const frames = ['a', 'b'].map((id) => panel(page, id).locator('[data-chart-frame]'));
        for (const id of ['a', 'b']) {
          await expect(panel(page, id).locator('[data-frame-ready="true"]')).toHaveCount(1);
          await expect(panel(page, id).locator('canvas:not([data-retired])')).toHaveAttribute(
            'data-engine',
            'wasm-webgl2',
          );
        }
        const settle = () => page.evaluate(() => new Promise((r) => setTimeout(r, 500)));
        await settle();
        const none = await Promise.all(frames.map((f) => f.screenshot()));
        const toggle = panel(page, 'a').getByRole('button', {
          name: /^Select inspector_two\{series="k1"\}/,
        });
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-pressed', 'true');
        const focus = [1, 3, 5].map((i) => parseInt(colour.dark.focus.slice(i, i + 2), 16));
        for (const [k, f] of frames.entries()) {
          await expect
            .poll(
              async () => {
                const shot = await f.screenshot();
                if (shot.equals(none[k] ?? Buffer.alloc(0))) return 'unchanged';
                const img = decodePng(shot);
                let n = 0;
                for (let i = 0; i < img.px.length; i += 4) {
                  const d = Math.max(
                    ...[0, 1, 2].map((c) => Math.abs((img.px[i + c] ?? 0) - (focus[c] ?? 0))),
                  );
                  if (d <= 8) n++;
                }
                return n >= 50 ? 'focused' : `focus pixels ${String(n)}`;
              },
              { message: `panel ${String(k)}`, timeout: 10_000 },
            )
            .toBe('focused');
        }
        await toggle.click();
        await expect(frames[1] ?? page.locator('none')).toHaveAttribute('data-selection-keys', '');
        // Off the legend row: a row under the pointer emphasises its line (#535), which the
        // baseline, taken before the pointer came, does not have (#687).
        await page.mouse.move(0, 0);
        for (const [k, f] of frames.entries()) {
          await expect
            .poll(async () => (await f.screenshot()).equals(none[k] ?? Buffer.alloc(0)), {
              message: `panel ${String(k)} restored`,
              timeout: 10_000,
            })
            .toBe(true);
        }
      },
    );
  });

  test('e2e:selection-logs', async ({ page, request }) => {
    test.setTimeout(120_000);
    await withBoard(
      page,
      request,
      'inspector logs',
      LOGS_BOARD,
      (u) => boardUrl(u, S_FROM, S_TO),
      async () => {
        const rows = (id: string) => panel(page, id).locator('[data-log-row]');
        const line = (id: string, text: string) => rows(id).filter({ hasText: text });
        await expect(rows('l1')).toHaveCount(3);
        await expect(rows('l2')).toHaveCount(3);
        const state = async (id: string) =>
          rows(id).evaluateAll((els) =>
            els.map(
              (el) =>
                `${el.querySelector('[data-log-line]')?.textContent ?? ''}:${el.hasAttribute('data-selected') ? 'sel' : el.hasAttribute('data-muted') ? 'mute' : '-'}`,
            ),
          );
        // (a) The s1 row at 12:00:10 in L1: the other s1 row and the s2 row are muted (T25 §10).
        await line('l1', 's1 line at 12:00:10').click();
        for (const id of ['l1', 'l2']) {
          await expect
            .poll(() => state(id))
            .toEqual([
              's1 line at 12:00:40:mute',
              's2 line at 12:00:20:mute',
              's1 line at 12:00:10:sel',
            ]);
        }
        const bFrame = panel(page, 'b').locator('[data-chart-frame]');
        await expect(bFrame).not.toHaveAttribute('data-selection-keys', '');
        // (b) Esc twice restores every row.
        await page.keyboard.press('Escape');
        await page.keyboard.press('Escape');
        for (const id of ['l1', 'l2']) {
          await expect
            .poll(() => state(id))
            .toEqual(['s1 line at 12:00:40:-', 's2 line at 12:00:20:-', 's1 line at 12:00:10:-']);
        }
        // (c) H's first column: the two 15 s steps in its pixel, [12:00:00, 12:00:30) (#857).
        await clickAt(page, await plotPoint(page, 'h', S_FROM + 7_500, 0.5, S_FROM, S_TO));
        await expect(heading(page)).toHaveText('H');
        for (const id of ['l1', 'l2']) {
          await expect
            .poll(() => state(id))
            .toEqual([
              's1 line at 12:00:40:mute',
              's2 line at 12:00:20:sel',
              's1 line at 12:00:10:sel',
            ]);
        }
        // (d) The s2 row in L2: only it, in L1 too.
        // The right-hand panel's row, by keyboard: the open 720 px sheet (#317) floats over it.
        await line('l2', 's2 line at 12:00:20').focus();
        await page.keyboard.press('Enter');
        for (const id of ['l1', 'l2']) {
          await expect
            .poll(() => state(id))
            .toEqual([
              's1 line at 12:00:40:mute',
              's2 line at 12:00:20:sel',
              's1 line at 12:00:10:mute',
            ]);
        }
        // (e) Select k1 in B's legend: a foreign key selects and mutes nothing.
        await panel(page, 'b')
          .getByRole('button', { name: /^Select inspector_two\{series="k1"\}/ })
          .click();
        for (const id of ['l1', 'l2']) {
          await expect
            .poll(() => state(id))
            .toEqual(['s1 line at 12:00:40:-', 's2 line at 12:00:20:-', 's1 line at 12:00:10:-']);
        }
      },
    );
  });

  test('e2e:pivot-destination', async ({ page, request }) => {
    test.setTimeout(120_000);
    const since = Date.now();
    await withBoard(
      page,
      request,
      'inspector kinds',
      KINDS,
      (u) => boardUrl(u, K_FROM, K_TO, '&f=env%3Dprod'),
      async () => {
        await inspectP(page);
        const explore = current(page).locator('a[data-pivot="explore"]');
        // #193: Explore applies the filters, so the chip carries them and names nothing dropped.
        await expect(explore.locator('xpath=..')).toContainText('Carried: time, filters');
        await expect(explore.locator('xpath=..')).not.toContainText('Filters not applied');
        const exploreHref = (await explore.getAttribute('href')) ?? '';
        await current(page).locator('a[data-pivot="logs"]').click();
        await expect(page).toHaveURL(/\/explore\/logs\?/);
        await expect(page.locator('[data-log-row]')).toHaveCount(1);
        await expect(page.locator('[data-log-row]')).toContainText('prod: payment authorisation');
        const sent = await fakeRequests(request, { path: '/api/logs/v1/query_range' });
        const mine = sent.filter((r) => r.receivedAtMs >= since && r.query.includes('env="prod"'));
        expect(mine.length).toBeGreaterThan(0);
        expect(mine[0]?.query).toContain('service_name="checkout"');
        await page.goBack();
        await inspectP(page);
        const beforeExplore = Date.now();
        await current(page).locator('a[data-pivot="explore"]').click();
        await expect(page).toHaveURL(/\/explore\/metrics\?/);
        const u = new URL(page.url());
        expect(u.searchParams.get('q')).toBe(P99);
        expect(u.searchParams.getAll('f')).toEqual(['env=prod']);
        expect(new URL(exploreHref, 'http://x').searchParams.get('q')).toBe(P99);
        await expect(page.getByRole('list', { name: 'Label filters' })).toContainText('env=prod');
        // The Explore › Metrics request applies the filter as an equality matcher (T25-010).
        await expect
          .poll(async () => {
            const prom = await fakeRequests(request, { path: '/api/v1/query_range' });
            return prom.some(
              (r) =>
                r.receivedAtMs >= beforeExplore &&
                r.query.includes('env="prod"') &&
                r.query.includes('histogram_quantile'),
            );
          })
          .toBe(true);
      },
    );
  });

  test('e2e:inspector-motion', async ({ browser, request }) => {
    test.setTimeout(120_000);
    for (const reducedMotion of ['reduce', 'no-preference'] as const) {
      const ctx = await browser.newContext({
        baseURL: HTTP_BFF,
        viewport: { width: 1440, height: 900 },
        reducedMotion,
      });
      const page = await ctx.newPage();
      try {
        await withBoard(
          page,
          request,
          'inspector kinds',
          KINDS,
          (u) => boardUrl(u, K_FROM, K_TO),
          async () => {
            // The sheet's computed state in the first animation frame after the next pointer or
            // key gesture: armed in the page before the gesture, so a slow round trip cannot let
            // the open's animation end before it is read.
            interface Probe {
              present: boolean;
              opacity: string;
              transform: string;
              /** The CSS animations that run on the sheet, by their duration (ms). */
              animations: number[];
              layers: number;
              layerDuration: string;
            }
            const arm = (type: 'pointerup' | 'keyup', frame = true) =>
              page.evaluate(
                ([t, f]) => {
                  const w = window as unknown as { __probe: Probe | null };
                  w.__probe = null;
                  document.addEventListener(
                    t,
                    () => {
                      // After React's commit of the gesture (a task), then the next frame.
                      setTimeout(() => {
                        const later = (cb: () => void): void => {
                          if (f) requestAnimationFrame(cb);
                          else cb();
                        };
                        later(() => {
                          const a = document.querySelector<HTMLElement>('[data-inspector]');
                          const layer = document.querySelector<HTMLElement>(
                            '[data-inspector-content]',
                          );
                          const st = a === null ? null : getComputedStyle(a);
                          w.__probe = {
                            present: a !== null,
                            opacity: st?.opacity ?? '',
                            transform: st?.transform ?? '',
                            // Not by name: a build shortens the names of CSS modules (#788).
                            animations: (a?.getAnimations() ?? [])
                              .filter((x) => x instanceof CSSAnimation && x.playState === 'running')
                              .map((x) => Number(x.effect?.getComputedTiming().duration)),
                            layers: document.querySelectorAll('[data-inspector-content]').length,
                            layerDuration:
                              layer === null ? '' : getComputedStyle(layer).transitionDuration,
                          };
                        });
                      }, 0);
                    },
                    { capture: true, once: true },
                  );
                },
                [type, frame] as const,
              );
            const read = async (): Promise<Probe> => {
              await expect
                .poll(() =>
                  page.evaluate(() => (window as unknown as { __probe: unknown }).__probe),
                )
                .not.toBeNull();
              return page.evaluate(() => (window as unknown as { __probe: Probe }).__probe);
            };
            const at = await plotPoint(page, 'p1', P_T, 0.12, K_FROM, K_TO);
            // Left of the open 720 px sheet (#317), which floats over the right of the plot.
            const at2 = await plotPoint(page, 'p1', K_FROM + 30 * 60_000, 0.12, K_FROM, K_TO);
            await arm('pointerup');
            await page.mouse.click(at.x, at.y);
            const open = await read();
            await sheetSettled(page);
            await arm('pointerup');
            await page.mouse.click(at2.x, at2.y);
            const change = await read();
            await page.keyboard.press('Escape');
            // Read right after the close's commit: a slow engine may skip frames for 200 ms.
            await arm('keyup', false);
            await page.keyboard.press('Escape');
            const closed = await read();
            if (reducedMotion === 'reduce') {
              expect(open.opacity).toBe('1');
              expect(open.transform).toBe('none');
              expect(open.animations).toEqual([]);
              expect(change.layers).toBe(1);
              expect(closed.present).toBe(false);
            } else {
              // #282: the sheet zooms open from the clicked point over `motion.zoom-open`.
              expect(open.animations).toEqual([400]);
              expect(change.layers).toBe(2);
              expect(change.layerDuration).toBe('0.15s');
              expect(closed.present).toBe(true);
              await expect(page.locator('[data-inspector]')).toHaveCount(0, { timeout: 500 });
            }
          },
        );
      } finally {
        await ctx.close();
      }
    }
  });
});

/**
 * T25 §8: nothing of one tenant's Inspector, charts or log list survives a tenant change on the same
 * Explore route (Back or Forward between tenants keeps the page mounted), also when the destination's
 * result is cached. On the stub: demo, sandbox, then Back to demo.
 */
test.describe('e2e:inspector-tenant', () => {
  const PAGES = [
    ['metrics', '/explore/metrics?from=now-1h&to=now&refresh=off&q=http_requests_total'],
    ['logs', `/explore/logs?from=now-1h&to=now&refresh=off&q=${e('{service_name="stub"}')}`],
  ] as const;

  /** Opens the Inspector on the page's chart (metrics) or its third log line (logs). */
  async function inspectHere(page: Page, kind: 'metrics' | 'logs'): Promise<void> {
    if (kind === 'logs') {
      await page.locator('[data-log-row]').nth(2).click();
    } else {
      const frame = page.locator('[data-chart-frame][data-frame-ready="true"]');
      await expect(page.getByRole('table').getByRole('row')).toHaveCount(4);
      const box = await frame.boundingBox();
      const [px = 0, py = 0, pw = 0, ph = 0] =
        (await frame.getAttribute('data-plot'))?.split(',').map(Number) ?? [];
      if (box === null) throw new Error('no chart');
      for (let f = 0.1; f < 0.95; f += 0.05) {
        await page.mouse.click(box.x + px + pw * 0.5, box.y + py + ph * f);
        if ((await page.locator('[data-inspector]').count()) > 0) break;
      }
    }
    await expect(aside(page)).toBeVisible();
  }

  for (const [kind, path] of PAGES) {
    for (const closed of [false, true]) {
      test(`${kind}, sheet ${closed ? 'closed' : 'open'}`, async ({ page }) => {
        // demo first (its result cached), then sandbox in the same page, then Back to demo: the
        // destination's result is cached, so its chart could draw at once (review r2).
        await page.goto(`/t/demo${path}`);
        await page.locator('html[data-shell-ready="true"]').waitFor();
        await expect(
          page.locator('[data-chart-frame][data-frame-ready="true"]').first(),
        ).toBeVisible();
        await page.evaluate(() => {
          history.pushState(null, '', location.href.replace('/t/demo/', '/t/sandbox/'));
          dispatchEvent(new PopStateEvent('popstate'));
        });
        await expect(page).toHaveURL(/\/t\/sandbox\/explore\//);
        await expect(page.locator('a[href^="/t/sandbox/"]').first()).toBeAttached();
        await inspectHere(page, kind);
        const before = (await current(page).locator('[data-inspector-value]').textContent()) ?? '';
        expect(before).not.toBe('');
        if (closed) {
          await aside(page).getByRole('button', { name: 'Close Inspector' }).click();
          await expect(page.locator('[data-inspector]')).toHaveCount(0);
        }
        // Marks sandbox's canvases and log rows, then watches every DOM change once the page shows
        // demo (its links): any of them, the sheet, its live text or a drawn selection is a trace.
        await page.evaluate(() => {
          for (const el of document.querySelectorAll('canvas, [data-log-row]')) {
            el.setAttribute('data-old-tenant', '');
          }
          const w = window as unknown as { __traces: string[] };
          w.__traces = [];
          new MutationObserver(() => {
            if (document.querySelector('a[href^="/t/demo/"]') === null) return;
            if (document.querySelector('canvas[data-old-tenant]') !== null)
              w.__traces.push('old canvas');
            if (document.querySelector('[data-log-row][data-old-tenant]') !== null)
              w.__traces.push('old log row');
            if (document.querySelector('[data-inspector]') !== null) w.__traces.push('sheet');
            const live = document.querySelector('[data-inspector-live]')?.textContent ?? '';
            if (live !== '') w.__traces.push(`live ${live}`);
            for (const f of document.querySelectorAll('[data-chart-frame]')) {
              const k = f.getAttribute('data-selection-keys') ?? '';
              if (k !== '') w.__traces.push(`selection ${k}`);
            }
            if (document.querySelector('[data-log-row][data-selected]') !== null)
              w.__traces.push('log selection');
          }).observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            characterData: true,
          });
        });
        // Back: the page stays mounted.
        await page.goBack();
        await expect(page).toHaveURL(/\/t\/demo\/explore\//);
        await expect(
          page.locator('[data-chart-frame][data-frame-ready="true"]').first(),
        ).toBeVisible();
        await page.waitForTimeout(400);
        expect(
          await page.evaluate(() => (window as unknown as { __traces: string[] }).__traces),
        ).toEqual([]);
        await expect(page.locator('canvas[data-old-tenant]')).toHaveCount(0);
        await expect(page.locator('[data-inspector]')).toHaveCount(0);
        await expect(page.locator('[data-inspector-live]')).toHaveText('');
      });
    }
  }
});

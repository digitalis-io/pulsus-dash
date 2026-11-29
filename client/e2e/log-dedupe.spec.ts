/**
 * `e2e:log-dedupe` (T26 §10; T26-021, T26-022, T26-027; #372; every browser): the log harness with
 * 10⁶ held lines, each repeated four times (`repeat: 4`). Display › Dedupe › Signature (from the
 * keyboard) shows "Deduplicating…" while it scans, then "750,000 duplicate lines hidden" and the
 * cap note at 100 000 rows, and the polite count; the longest frame gap while it scans stays under
 * 250 ms (recorded with the scan time); Off shows the unfiltered list again.
 */
import { expect, test } from '@playwright/test';
import { openBench } from './logStreamBench.ts';

test('e2e:log-dedupe', async ({ page }) => {
  test.setTimeout(300_000);
  await openBench(page, { latencyMs: 0, repeat: 4 }, 240_000);
  // Every note the derived list's footer shows, in order, and the frame gaps from now on.
  await page.evaluate(() => {
    const w = window as unknown as {
      __notes: string[];
      __gap: number;
      __gapStop: boolean;
      __t0: number;
    };
    w.__notes = [];
    w.__gap = 0;
    w.__gapStop = false;
    new MutationObserver(() => {
      for (const el of document.querySelectorAll('[data-log-derived-note]')) {
        const text = el.textContent;
        if (w.__notes.at(-1) !== text) w.__notes.push(text);
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
    let last = performance.now();
    const tick = (now: number) => {
      w.__gap = Math.max(w.__gap, now - last);
      last = now;
      if (!w.__gapStop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  // Display › Dedupe › Signature, from the keyboard.
  const display = page.getByRole('button', { name: 'Display' });
  await display.focus();
  await page.keyboard.press('Enter');
  const signature = page.getByRole('menuitemradio', { name: 'Signature' });
  await signature.focus();
  const t0 = await page.evaluate(() => performance.now());
  await page.keyboard.press('Enter');
  await expect(signature).toHaveCount(0);
  const derived = page.locator('[data-log-derived]');
  await expect(derived).toHaveCount(1);
  // The footer is the derived list's last row: End shows it while the scan runs.
  await derived.focus();
  await page.keyboard.press('End');
  const live = page.locator('[data-log-filter-live]');
  await expect(live).toHaveText('250,000 rows for 1,000,000 loaded lines', { timeout: 120_000 });
  const scanMs = (await page.evaluate(() => performance.now())) - t0;
  const gap = await page.evaluate(() => {
    const w = window as unknown as { __gap: number; __gapStop: boolean };
    w.__gapStop = true;
    return w.__gap;
  });
  test
    .info()
    .annotations.push(
      { type: 'dedupe scan of 10⁶ lines (ms)', description: scanMs.toFixed(0) },
      { type: 'longest frame gap while scanning (ms)', description: gap.toFixed(1) },
    );
  expect(gap, 'the scan runs in slices').toBeLessThan(250);

  // At the end of the list: the hidden count and the cap note.
  await derived.focus();
  await page.keyboard.press('End');
  const notes = page.locator('[data-log-derived-footer] [data-log-derived-note]');
  await expect(notes).toHaveText([
    '750,000 duplicate lines hidden',
    'Showing the first 100,000 rows. Turn dedupe off to see the rest.',
  ]);
  const seen = await page.evaluate(() => (window as unknown as { __notes: string[] }).__notes);
  expect(seen).toContain('Deduplicating…');
  // The rows: every fourth line, with its ×4 badge and hidden text.
  const first = derived.locator('[data-log-row]').first();
  await derived.focus();
  await page.keyboard.press('Home');
  await expect(first.locator('[data-log-dupes]')).toHaveText('×4');
  await expect(first).toContainText('4 similar lines');
  const rows = await derived
    .locator('[data-log-row]')
    .evaluateAll((els) => els.slice(0, 4).map((e) => Number((e as HTMLElement).dataset['ord'])));
  expect(rows).toEqual([0, 4, 8, 12]);

  // Off: the unfiltered list again.
  await display.click();
  await page.getByRole('menuitemradio', { name: 'Off' }).click();
  await expect(derived).toHaveCount(0);
  await expect(page.locator('[data-log-scroller=""]')).not.toHaveAttribute('inert');
});

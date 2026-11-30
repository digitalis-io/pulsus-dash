/**
 * `e2e:bargauge-panel` (#415; T22 §4.7.11, VIZ-101, VIZ-102): a board bar gauge of 300 hosts' disk
 * usage with 3 failing at 90 % (the `bargauge-disk` transcript) against the PulsusDB fake through
 * the http-mode BFF. The header's issue chip reads `■ 3 failing` and focuses the first failing row
 * (the mirror listbox's active option); `Show issues only` leaves the 3 failing rows; clicking a
 * row sets its label's board filter `f=host=…`.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';

const boardUrl = (uid: string): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

const filtersOf = (page: Page): string[] => new URL(page.url()).searchParams.getAll('f');

/** The option texts of the panel's mirror listbox, in draw order. */
const options = (p: Locator): Promise<string[]> =>
  p.getByRole('listbox').getByRole('option').allTextContents();

test.describe('e2e:bargauge-panel (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('e2e:bargauge-panel', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `G1 ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Disk',
        text: 'bargauge_disk',
        grid: [0, 0, 8, 12],
        vis: {
          kind: 'bargauge',
          unit: { id: 'percent' },
          options: { mode: 'lcd' },
          thresholds: { direction: 'above', steps: [{ value: 90, state: 'failing', label: '' }] },
        },
      },
    ]);
    await page.goto(boardUrl(uid));
    const disk = panel(page, 'Disk');
    await expect(disk).toHaveAttribute('data-panel-vis', 'bargauge');
    const frame = disk.locator('[data-chart-frame]').first();
    await expect(frame).toHaveAttribute('data-frame-ready', 'true');
    await expect(disk.getByRole('listbox').getByRole('option')).toHaveCount(300);

    // The chip: worst first, zero counts left out; it focuses the first failing row.
    const chip = disk.getByRole('button', { name: /^3 failing\. Go to the first failing/ });
    await expect(chip).toHaveText('■ 3 failing');
    await chip.click();
    const list = disk.getByRole('listbox');
    await expect(list).toBeFocused();
    const active = await list.getAttribute('aria-activedescendant');
    expect(active).not.toBeNull();
    // Value descending: host-0260 (97 %) is the first failing row.
    await expect(page.locator(`[id="${active ?? ''}"]`)).toHaveText(/^host-0260: 97 %, Failing/);

    // Show issues only: the 3 failing rows.
    const only = disk.getByRole('button', { name: 'Show issues only' });
    await only.click();
    await expect(only).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => options(disk)).toHaveLength(3);
    expect((await options(disk)).map((s) => s.slice(0, s.indexOf(':')))).toEqual([
      'host-0260',
      'host-0040',
      'host-0120',
    ]);

    // A click on the first row filters by its label.
    await expect(frame).toHaveAttribute('data-frame-ready', 'true');
    const plot = ((await frame.getAttribute('data-plot')) ?? '0,0,0,0').split(',').map(Number);
    const box = await frame.boundingBox();
    if (box === null) throw new Error('no frame box');
    const [x = 0, y = 0, w = 0] = plot;
    await page.mouse.click(box.x + x + w / 2, box.y + y + 10);
    await expect.poll(() => filtersOf(page)).toEqual(['host=host-0260']);
    await expect(page.getByRole('button', { name: 'Filter host: host-0260' })).toBeVisible();
  });
});

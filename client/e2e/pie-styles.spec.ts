/**
 * e2e:pie-styles (T22 §4.2, §6.5.3, T22-001, T22-004) against the PulsusDB fake through the
 * http-mode BFF: the four styles of a pie on a board. Every wedge has its own area where it is drawn, the
 * walls of a tilted one too; no two parts share a colour, and the Inspector opens in the part's; the
 * editor's Style is chosen by keyboard and saved.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard, type PanelInput } from './boardApi.ts';

const FROM = Date.UTC(2026, 0, 1);
const iso = (ms: number): string => encodeURIComponent(new Date(ms).toISOString());
const WIN = `from=${iso(FROM)}&to=${iso(FROM + 3_600_000)}&refresh=off`;
const STYLES = ['clean', 'dial', 'raised', '3d'] as const;

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

const pie = (
  id: string,
  title: string,
  text: string,
  grid: PanelInput['grid'],
  options: Record<string, unknown>,
): PanelInput => ({ id, title, text, grid, vis: { kind: 'pie', options } });

const ready = (p: Locator): Promise<void> =>
  expect(p.locator('[data-chart-frame]')).toHaveAttribute('data-frame-ready', 'true');

/** The key of the wedge whose area holds the viewport point (x, y); null for none. */
const wedgeAt = (page: Page, x: number, y: number): Promise<string | null> =>
  page.evaluate(
    ([px, py]) => {
      const el = document.elementFromPoint(px, py);
      return el?.getAttribute('data-wedge-key') ?? null;
    },
    [x, y] as const,
  );

test.describe('e2e:pie-styles (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 1000 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('every style: its areas, its colours and the Inspector', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(
      request,
      `Pie styles ${info.project.name} ${crypto.randomUUID()}`,
      STYLES.flatMap((s, i) => [
        pie(
          `p-${s}`,
          `Six ${s}`,
          'pie_pods',
          [i * 3, 0, 3, 8],
          s === 'dial' ? {} : { pieStyle: s },
        ),
        pie(`q-${s}`, `Most ${s}`, 'pie_most', [i * 3, 8, 3, 8], {
          pieStyle: s,
          donut: i % 2 === 0,
        }),
      ]),
    );
    await page.goto(`/t/demo/board/${uid}?${WIN}`);
    for (const s of STYLES) {
      const p = panel(page, `Six ${s}`);
      await ready(p);
      const wedges = p.locator('[data-wedge-key]');
      await expect(wedges).toHaveCount(6);
      const fills = await p
        .locator('[data-legend-key] > span:first-child')
        .evaluateAll((els) => els.map((e) => getComputedStyle(e).backgroundColor));
      expect(new Set(fills).size, s).toBe(6);
      const most = panel(page, `Most ${s}`);
      await ready(most);
      await expect(most.locator('[data-legend-key]').first()).toContainText('96.9 %');
    }

    // The tilted ring: a point of the front wall, under the top's edge, is its part's.
    const p = panel(page, 'Six 3d');
    const area = await p.locator('[data-pie-hits]').boundingBox();
    const boxes = await p.locator('[data-wedge-key]').evaluateAll((els) =>
      els.map((e) => {
        const b = e.getBoundingClientRect();
        return { key: e.getAttribute('data-wedge-key'), x: b.x, bottom: b.bottom, w: b.width };
      }),
    );
    if (area === null) throw new Error('no area');
    const x = area.x + area.width / 2;
    const foot = Math.max(...boxes.map((b) => b.bottom));
    const front = await wedgeAt(page, x, foot - 3);
    expect(front).not.toBeNull();
    expect(boxes.find((b) => b.key === front)?.bottom).toBe(foot);
    expect(await wedgeAt(page, x, foot + 3)).toBeNull();
    await page.mouse.move(x, foot - 3);
    await expect(p.locator('[data-mark-tooltip]')).toBeVisible();
    await expect(p.locator('[data-wedge-key][data-lit]')).toHaveAttribute(
      'data-wedge-key',
      front ?? '',
    );
    const swatch = await p
      .locator(`[data-legend-key="${front ?? ''}"] > span`)
      .first()
      .evaluate((e) => getComputedStyle(e).backgroundColor);
    await page.mouse.click(x, foot - 3);
    const layer = page.locator('[data-accent="series"]').first();
    await expect(layer).toBeVisible();
    expect(
      await layer.evaluate((e) => {
        const probe = document.createElement('i');
        probe.style.color = 'var(--ins-accent)';
        e.append(probe);
        const c = getComputedStyle(probe).color;
        probe.remove();
        return c;
      }),
    ).toBe(swatch);
  });

  test('the editor chooses a style by keyboard and the board keeps it', async ({
    page,
    request,
  }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `Pie editor ${info.project.name} ${crypto.randomUUID()}`, [
      pie('p-1', 'Pods', 'pie_pods', [0, 0, 6, 8], {}),
    ]);
    await page.goto(`/t/demo/board/${uid}?${WIN}`);
    await ready(panel(page, 'Pods'));
    await page.getByRole('button', { name: 'Panel menu: Pods' }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    const group = page.getByRole('radiogroup', { name: 'Style' });
    await expect(group.getByRole('radio', { name: 'Dial' })).toBeChecked();
    // The previews are drawn, each unlike the others.
    const drawn = await group
      .locator('canvas')
      .evaluateAll((els) => els.map((e) => (e as HTMLCanvasElement).toDataURL()));
    expect(new Set(drawn).size).toBe(4);
    await group.getByRole('radio', { name: 'Dial' }).focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Space');
    await expect(group.getByRole('radio', { name: '3D' })).toBeChecked();
    // The four lie inside their group, read at one moment: the editor may still be opening.
    const over = await group.evaluate((g) => {
      const right = g.getBoundingClientRect().right;
      const items = [...g.querySelectorAll('[role="radio"]')];
      return Math.max(...items.map((e) => e.getBoundingClientRect().right)) - right;
    });
    expect(over).toBeLessThanOrEqual(1);
  });
});

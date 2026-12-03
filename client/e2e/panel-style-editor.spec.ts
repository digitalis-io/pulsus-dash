/**
 * `e2e:panel-style-editor` (plan #411 §5 E1; T27 §10 S13, VIZ-149 without the threshold Areas step,
 * which joins with #409): keyboard only against the PulsusDB fake through the http-mode BFF. Edit
 * mode by Shift+E, the panel menu, Edit panel; then the Style section's Shape Stacked, Stacking
 * 100 % and Scale Log 10, each redrawing the preview; every tab stop of the section shows its focus
 * ring in the dark and the light theme; the save shortcut stores exactly those keys, and the board
 * panel after a reload draws the preview's style.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard } from './boardApi.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';

const boardUrl = (uid: string): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

interface TestHooks {
  nextDrawn(frameId: string): Promise<number>;
}

/** Tab (at most `max` times) until the focused element is inside (or is) `selector`. */
async function tabUntil(page: Page, selector: string, max = 80): Promise<void> {
  for (let i = 0; i < max; i++) {
    await page.keyboard.press('Tab');
    const there = await page.evaluate(
      (sel) => document.activeElement?.closest(sel) !== null,
      selector,
    );
    if (there) return;
  }
  throw new Error(`focus never reached ${selector}`);
}

/** ArrowRight (at most 8 times) until the focused option is `name`. */
async function arrowTo(page: Page, name: string): Promise<void> {
  for (let i = 0; i < 8; i++) {
    const at = await page.evaluate(() => document.activeElement?.textContent.trim() ?? '');
    if (at === name) return;
    await page.keyboard.press('ArrowRight');
  }
  throw new Error(`no option ${name}`);
}

/** Whether the focused element, or the part that draws it (a checkbox's box), shows a ring. */
async function focusRing(page: Page): Promise<{ ok: boolean; what: string }> {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!(el instanceof HTMLElement)) return { ok: false, what: 'nothing' };
    const ringed = (x: Element): boolean => {
      const s = getComputedStyle(x);
      return (s.outlineStyle !== 'none' && s.outlineWidth !== '0px') || s.boxShadow !== 'none';
    };
    const parts = [el, ...(el.closest('label')?.querySelectorAll('*') ?? [])];
    const what = `${el.tagName} ${el.getAttribute('aria-label') ?? el.textContent}`.trim();
    return { ok: parts.some(ringed), what };
  });
}

test.describe('e2e:panel-style-editor (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('e2e:panel-style-editor keyboard only: preset, 100 %, Log 10; preview = saved', async ({
    page,
    request,
  }, info) => {
    test.setTimeout(180_000);
    uid = await createBoard(request, `S13 ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Memory',
        text: 'node_memory_free_bytes',
        grid: [0, 0, 8, 10],
        vis: { kind: 'line' },
      },
    ]);
    await page.goto(boardUrl(uid));
    const memory = panel(page, 'Memory');
    await expect(memory.locator('[data-frame-ready="true"]')).toHaveCount(1);

    // Edit mode, the panel menu, Edit panel: by keyboard.
    await page.locator('body').press('Shift+E');
    await expect(page.getByRole('button', { name: 'Done' })).toBeVisible();
    const menu = page.getByRole('button', { name: 'Panel menu: Memory' });
    await menu.focus();
    await page.keyboard.press('Enter');
    const edit = page.getByRole('menuitem', { name: 'Edit panel' });
    await expect(edit).toBeVisible();
    for (let i = 0; i < 12; i++) {
      if (await edit.evaluate((el) => el === document.activeElement)) break;
      await page.keyboard.press('ArrowDown');
    }
    await page.keyboard.press('Enter');
    const editor = page.getByRole('dialog', { name: 'Edit panel' });
    const style = editor.locator('[data-style-section]');
    await expect(style).toBeVisible();
    const preview = editor.locator('[data-panel-preview]');
    await expect(preview.locator('[data-frame-ready="true"]')).toHaveCount(1);
    const host = preview.locator('[data-preview-host]');
    const frameId = await preview.locator('[data-chart-frame]').getAttribute('data-frame-id');
    const probe = await page.evaluate(() => '__dashTest' in window);

    let shot = await host.screenshot();
    /** After an edit's key: the preview draws something new within 1 s (and ≤ 50 ms on the probe). */
    const redrawn = async (key: () => Promise<void>): Promise<void> => {
      const next =
        probe && frameId !== null
          ? page.evaluate(
              (f) =>
                (window as unknown as { __dashTest: TestHooks }).__dashTest
                  .nextDrawn(f)
                  .then(() => performance.now()),
              frameId,
            )
          : null;
      const at = await page.evaluate(() => performance.now());
      await key();
      if (next !== null) expect((await next) - at).toBeLessThanOrEqual(50);
      await expect
        .poll(async () => Buffer.compare(await host.screenshot(), shot) !== 0, { timeout: 1000 })
        .toBe(true);
      shot = await host.screenshot();
    };

    // Shape: the arrows to Stacked, Space.
    await tabUntil(page, '[data-style-section] [aria-label="Shape"]');
    await arrowTo(page, 'Stacked');
    await expect(
      style.getByRole('radiogroup', { name: 'Shape' }).getByRole('radio', { name: 'Stacked' }),
    ).toBeFocused();
    await redrawn(() => page.keyboard.press('Space'));

    // Stacking: the arrows to 100 %, Space.
    await tabUntil(page, '[data-style-section] [aria-label="Stacking"]');
    await arrowTo(page, '100 %');
    await redrawn(() => page.keyboard.press('Space'));
    await expect(preview).toHaveAttribute('data-panel-style', /"mode":"percent"/);

    // Scale: open with the keyboard, down to Log 10, Enter.
    await tabUntil(page, '[data-style-axes] button[aria-haspopup]');
    await page.keyboard.press('Enter');
    const log10 = page.getByRole('option', { name: 'Log 10' });
    await expect(page.getByRole('listbox')).toBeVisible();
    for (let i = 0; i < 6; i++) {
      if (await log10.evaluate((el) => el === document.activeElement)) break;
      await page.keyboard.press('ArrowDown');
    }
    await redrawn(() => page.keyboard.press('Enter'));
    const recorded = await preview.getAttribute('data-panel-style');
    expect(recorded).toContain('"mode":"percent"');
    expect(recorded).toContain('"base":10');

    // Every tab stop of the section shows its focus ring, dark then light.
    for (const theme of ['dark', 'light'] as const) {
      await page.evaluate((th) => {
        document.documentElement.dataset['theme'] = th;
      }, theme);
      await style.getByRole('button', { name: 'Style', exact: true }).focus();
      let stops = 0;
      for (;;) {
        const ring = await focusRing(page);
        expect(ring.ok, `${theme}: ${ring.what}`).toBe(true);
        stops += 1;
        await page.keyboard.press('Tab');
        if (
          !(await page.evaluate(
            () => document.activeElement?.closest('[data-style-section]') !== null,
          ))
        )
          break;
        expect(stops).toBeLessThan(80);
      }
      expect(stops).toBeGreaterThan(10);
    }
    await page.evaluate(() => {
      document.documentElement.dataset['theme'] = 'dark';
    });

    // Save by the shortcut; the stored spec holds exactly the edits.
    await style.getByRole('button', { name: 'Style', exact: true }).focus();
    await page.keyboard.press('ControlOrMeta+s');
    await expect
      .poll(async () => {
        const r = await request.get(`${BOARDS_API}/${uid ?? ''}`);
        const b = (await r.json()) as {
          spec: { panels: { vis: { options?: unknown; axes?: unknown } }[] };
        };
        return b.spec.panels[0]?.vis;
      })
      .toEqual({
        kind: 'line',
        options: { fillOpacity: 60, stack: 'percent' },
        axes: { left: { scale: { kind: 'log', base: 10 } } },
      });

    // Reload: the board panel draws the preview's style.
    await page.goto(boardUrl(uid));
    await expect(memory.locator('[data-frame-ready="true"]')).toHaveCount(1);
    await expect(memory).toHaveAttribute('data-panel-style', recorded ?? '');
  });
});

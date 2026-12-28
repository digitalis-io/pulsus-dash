/**
 * `e2e:panel-description` (#888 part D2; VIZ-152, T24-008, T24-018): against the PulsusDB fake through the
 * http-mode BFF, a panel gets a description in its editor, which is there after a save and a reload. On a panel
 * 290 px wide with a long title its button is hovered, focused and pressed with the tools showing, in View and in
 * Edit mode, and it is the topmost element at its centre; on a phone a tap opens it. An image and a handler in the
 * text, and in a variable's value that the address brings, load and run nothing.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, deleteBoard, panelSpec } from './boardApi.ts';
import { axeSerious } from './helpers.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';
/** The board spec version that has descriptions (a save stores it or a later one). */
const VERSION = 40;
const LONG = 'Requests a second of every service behind the front door';
const TEXT =
  'The **95th percentile**, see [runbook](https://runbooks.test/a)\n\n- over 300 ms: *look*';

const boardUrl = (uid: string, more = ''): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off${more}`;

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });
const about = (page: Page, title: string): Locator =>
  page.getByRole('button', { name: `About ${title}`, exact: true });
const opened = (page: Page, title: string): Locator =>
  page.getByRole('dialog', { name: `About ${title}`, exact: true });

/** Whether `button` is what a press at its centre meets. */
const topmost = (button: Locator): Promise<boolean> =>
  button.evaluate((b) => {
    const r = b.getBoundingClientRect();
    const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return at !== null && b.contains(at);
  });

test.describe('e2e:panel-description (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test.beforeEach(async ({ request }, info) => {
    const chart = (id: string, title: string, grid: [number, number, number, number]) =>
      panelSpec({ id, title, grid, text: 'tile_fields', vis: { kind: 'line' } });
    const spec = {
      title: `PD ${info.project.name} ${crypto.randomUUID()}`,
      variables: [
        {
          name: 'svc',
          label: 'Service',
          kind: 'custom',
          values: ['checkout', 'web'],
          multi: false,
          includeAll: false,
          sort: 'none',
        },
      ],
      panels: [
        { ...chart('p-1', LONG, [0, 0, 3, 7]), description: TEXT },
        chart('p-2', 'Plain', [3, 0, 5, 7]),
        {
          id: 'w-1',
          title: 'Notes',
          description:
            'For $svc: ![pic](/probe-text.png) <img src="/probe-html.png" onerror="window.__xss=1">',
          grid: { x: 8, y: 0, w: 4, h: 7 },
          vis: { kind: 'text', options: { mode: 'markdown', content: 'Hello' } },
        },
      ],
      sections: [],
    };
    const created = await request.post(BOARDS_API, { data: { spec } });
    expect(created.status()).toBe(201);
    uid = ((await created.json()) as { uid: string }).uid;
  });
  const board = (more = ''): string => boardUrl(uid ?? '', more);

  test('written in the editor, saved, and there after a reload', async ({ page, request }) => {
    await page.goto(board());
    await expect(about(page, LONG)).toBeVisible();
    await expect(about(page, 'Plain')).toHaveCount(0);
    await panel(page, 'Plain').hover();
    await page.getByRole('button', { name: 'Panel menu: Plain' }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit panel' });
    const field = editor.getByRole('textbox', { name: 'Description' });
    const low = (await field.boundingBox())?.height ?? 0;
    await field.click();
    await page.keyboard.type('Use of $svc, **in percent**');
    await page.keyboard.press('Enter');
    await page.keyboard.type('- cpu\n- mem\n- disk\n- net');
    // It grows with its text.
    expect((await field.boundingBox())?.height ?? 0).toBeGreaterThan(low + 20);
    const preview = editor.locator('[data-panel-preview]');
    await preview.getByRole('button', { name: 'About Plain' }).click();
    await expect(opened(page, 'Plain').getByRole('listitem')).toHaveCount(4);
    await page.keyboard.press('Escape');
    await editor.getByRole('button', { name: 'Done' }).last().click();
    await expect(editor).toHaveCount(0);
    const stored = async () => {
      const r = await request.get(`${BOARDS_API}/${uid ?? ''}`);
      return (await r.json()) as {
        schema_version: number;
        spec: { panels: { description?: string }[] };
      };
    };
    await expect
      .poll(async () => (await stored()).spec.panels[1]?.description)
      .toBe('Use of $svc, **in percent**\n- cpu\n- mem\n- disk\n- net');
    expect((await stored()).schema_version).toBeGreaterThanOrEqual(VERSION);

    await page.goto(board('&var-svc=web'));
    await about(page, 'Plain').click();
    const d = opened(page, 'Plain');
    await expect(d.locator('strong')).toHaveText('in percent');
    await expect(d).toContainText('Use of web');
  });

  test('on a narrow panel: the button is over the tools, in View and in Edit mode', async ({
    page,
  }) => {
    await page.goto(board());
    const p = panel(page, LONG);
    const button = about(page, LONG);
    await expect(button).toBeVisible();
    const width = (await p.boundingBox())?.width ?? 0;
    expect(width).toBeGreaterThan(200);
    expect(width).toBeLessThan(310);
    for (const mode of ['view', 'edit']) {
      if (mode === 'edit') await page.getByRole('button', { name: 'Edit board' }).click();
      // The tools show, and the button beside them.
      await p.hover();
      const menu = page.getByRole('button', { name: `Panel menu: ${LONG}` });
      await expect(menu.locator('xpath=..')).toHaveCSS('opacity', '1');
      expect(await topmost(button), mode).toBe(true);
      expect(await topmost(menu), mode).toBe(true);
      // A title that is cut shows that it is.
      const box = await button.boundingBox();
      const head = await p.boundingBox();
      if (box === null || head === null) throw new Error('no box');
      expect(box.width).toBeGreaterThanOrEqual(24);
      expect(box.height).toBeGreaterThanOrEqual(24);
      expect(box.x + box.width).toBeLessThanOrEqual(head.x + head.width);
      const tools = await menu.locator('xpath=..').boundingBox();
      expect((tools?.x ?? 0) + (tools?.width ?? 0)).toBeLessThanOrEqual(box.x);

      // Pointer: the hint, then the text.
      await button.hover();
      const hint = page.getByRole('tooltip');
      await expect(hint).toHaveText('The 95th percentile, see runbook • over 300 ms: look');
      expect((await hint.boundingBox())?.width ?? 999).toBeLessThanOrEqual(320);
      expect(await topmost(button), mode).toBe(true);
      await button.click();
      const d = opened(page, LONG);
      await expect(d.locator('strong')).toHaveText('95th percentile');
      await expect(hint).toHaveCount(0);
      const link = d.getByRole('link', { name: 'runbook' });
      await expect(link).toHaveAttribute('href', 'https://runbooks.test/a');
      await expect(link).toHaveAttribute('target', '_blank');
      await page.keyboard.press('Escape');
      await expect(d).toHaveCount(0);
      await expect(button).toBeFocused();

      // Keyboard: focus hints, Enter opens, the link is the next stop.
      await page.mouse.move(2, 2);
      await page.keyboard.press('Shift+Tab');
      await expect(button).not.toBeFocused();
      await page.keyboard.press('Tab');
      await expect(button).toBeFocused();
      await expect(hint).toBeVisible();
      expect(await topmost(button), mode).toBe(true);
      await page.keyboard.press('Enter');
      await expect(d).toBeVisible();
      await expect(d.locator('strong')).toBeVisible();
      await page.keyboard.press('Tab');
      await expect(link).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(d).toHaveCount(0);
    }
    // It is no handle: a drag that starts on it moves nothing.
    const before = await p.getAttribute('data-grid');
    await button.hover();
    await page.mouse.down();
    await page.mouse.move(700, 600, { steps: 5 });
    await page.mouse.up();
    expect(await p.getAttribute('data-grid')).toBe(before);
  });

  test('nothing is loaded or run: not of the text, nor of a value in the address', async ({
    page,
  }) => {
    const probes: string[] = [];
    page.on('request', (r) => {
      // The page's own address has the value in it.
      const { hostname, pathname } = new URL(r.url());
      if (pathname.includes('probe') || hostname === 'evil.test') probes.push(r.url());
    });
    const value =
      '[Sign in](https://evil.test) **b** <img src="/probe-value.png" onerror="window.__xss=1">';
    await page.goto(board(`&var-svc=${encodeURIComponent(value)}`));
    const button = about(page, 'Notes');
    // A pointer that comes from somewhere, as a hand's does: the first event of a page alone starts no hint.
    await page.mouse.move(700, 700);
    await button.hover();
    await expect(page.getByRole('tooltip')).toContainText(`For ${value}: pic <img src=`);
    await button.click();
    const d = opened(page, 'Notes');
    await expect(d.locator('[data-about-text="formatted"]')).toHaveText(`For ${value}: pic`);
    await expect(d.locator('a, strong, img')).toHaveCount(0);
    await page.waitForTimeout(500);
    expect(probes).toEqual([]);
    expect(await page.evaluate(() => (window as { __xss?: unknown }).__xss)).toBeUndefined();
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`axe, with the text open (${theme})`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await page.goto(board());
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await about(page, LONG).click();
      await expect(opened(page, LONG).locator('strong')).toBeVisible();
      expect(await axeSerious(page)).toEqual([]);
    });
  }
});

test.describe('e2e:panel-description on a phone (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 390, height: 844 }, hasTouch: true });

  test('a tap opens it, as wide as the screen; a long text scrolls', async ({
    page,
    request,
  }, info) => {
    const long = `${TEXT}\n\n${'One more line of it.\n\n'.repeat(60)}`;
    const spec = {
      title: `PD phone ${info.project.name} ${crypto.randomUUID()}`,
      panels: [
        {
          ...panelSpec({ id: 'p-1', title: LONG, text: 'tile_fields', grid: [0, 0, 12, 7] }),
          description: long,
        },
        {
          ...panelSpec({ id: 'p-2', title: 'Small', text: 'tile_fields', grid: [0, 7, 3, 5] }),
          description: 'Small',
        },
      ],
      sections: [],
    };
    const created = await request.post(BOARDS_API, { data: { spec } });
    const { uid } = (await created.json()) as { uid: string };
    try {
      await page.goto(boardUrl(uid));
      // A panel three of twelve columns wide is hardly wider than the button: it is whole there.
      const small = await about(page, 'Small').boundingBox();
      const edge = await panel(page, 'Small').boundingBox();
      if (small === null || edge === null) throw new Error('no box');
      expect(small.width).toBeGreaterThanOrEqual(24);
      expect(small.x).toBeGreaterThanOrEqual(edge.x);
      expect(small.x + small.width).toBeLessThanOrEqual(edge.x + edge.width);
      expect(await topmost(about(page, 'Small'))).toBe(true);
      await about(page, LONG).tap();
      const d = opened(page, LONG);
      await expect(d.locator('strong')).toBeVisible();
      await expect(page.getByRole('tooltip')).toHaveCount(0);
      const text = d.locator('[data-about-text]');
      await expect
        .poll(async () => {
          const b = await text.boundingBox();
          return b === null ? null : [Math.round(b.x), Math.round(b.x + b.width)];
        })
        .toEqual([13, 377]);
      const box = await text.boundingBox();
      expect(box?.height ?? 999).toBeLessThanOrEqual(844 / 2 + 1);
      // By keyboard too: it has the focus as soon as it scrolls.
      await expect(text).toBeFocused();
      await page.keyboard.press('End');
      await expect.poll(() => text.evaluate((e) => e.scrollTop)).toBeGreaterThan(100);
      await page.touchscreen.tap(195, 830);
      await expect(d).toHaveCount(0);
    } finally {
      await deleteBoard(request, uid);
    }
  });
});

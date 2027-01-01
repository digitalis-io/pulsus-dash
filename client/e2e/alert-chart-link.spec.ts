/**
 * `e2e:alert-chart-link` (#793; #792 §4.3, §4.4): from a chart's alert to its page in the history, and
 * back. On the http-mode BFF with the overlay read and the history answered by `page.route`: a press on a
 * firing span and on its marks, by mouse, by touch and by keyboard, opens the alert; of two at once the
 * reader chooses; a drag from a mark still zooms. The alert's link opens the board with its time marked on
 * the panel, and Back returns. The same on a heatmap and a state timeline, whose marks stand under their
 * cells (#856). A real alert's page is `e2e:alert-event`'s; that the history answers a span
 * with its runs is `TestEventsForSpan`'s. Chromium only.
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard, type PanelInput } from './boardApi.ts';
import { aside, boardUrl, HIST, K_FROM, K_TO, P99, panel } from './inspectorBoards.ts';
import { abort, expectStayed, expectStyled, mark } from './sheets.ts';

const API = '/api/dash/v1/alerting';
const MIN = 60_000;
const [A0, A1] = [K_FROM + 10 * MIN, K_FROM + 25 * MIN];
const LINE: PanelInput = {
  id: 'p1',
  title: 'p99 latency',
  text: P99,
  // Its whole width: on a phone half of it has no room for a plot.
  grid: [0, 0, 12, 8],
  vis: { kind: 'line' },
};
const RULE = { uid: 'r-1', title: 'checkout p99', deleted: false };
const id = (n: number): string => String(n).padStart(32, '0');

function event(n: number, start: number, end: number) {
  return {
    rule: RULE,
    instance: id(n),
    at: start,
    start,
    startsBefore: false,
    end,
    endedBy: 'resolved',
    state: 'firing',
    severity: 'SEV2',
    value: '1.82',
    threshold: '1.5',
    ruleVersion: 1,
    silenced: false,
    isPlaceholder: false,
    labels: { pod: `pod-${String(n)}` },
  };
}
type Event = ReturnType<typeof event>;

const COUNTS = {
  total: 5,
  firing: 0,
  silenced: 0,
  maintenance: 0,
  pending: 0,
  nodata: 0,
  error: 0,
};
const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

/** One firing span, 10 to 25 min into the window, and the alerts behind it; what the history was asked. */
async function serve(page: Page, events: readonly Event[], board: string): Promise<string[]> {
  const asked: string[] = [];
  await page.route(`**${API}/boards/*/overlays?*`, (r) =>
    r.fulfill(
      json({
        board,
        from: K_FROM,
        to: K_TO,
        rules: [
          {
            uid: RULE.uid,
            kind: 'threshold',
            for: '5m',
            title: RULE.title,
            severity: 'SEV2',
            paused: false,
            condition: { type: 'threshold', ref: 'A', op: 'above', value: 1.5 },
            queryRefs: ['A'],
            panels: [{ panel: 'p1', refs: ['A'], link: { state: 'inSync' } }],
            state: 'normal',
            counts: COUNTS,
            problem: 'exact',
            problemKeys: [],
            spans: [{ from: A0, to: A1, clipped: false, state: 'firing' }],
            steps: [{ at: A0, n: 1 }],
            marks: [
              { at: A0, kind: 'onset' },
              { at: A1, kind: 'resolved' },
            ],
            truncated: false,
          },
        ],
      }),
    ),
  );
  await page.route(`**${API}/events?*`, (r) => {
    asked.push(new URL(r.request().url()).search);
    return r.fulfill(json({ items: events, firingNow: 0, gaps: [] }));
  });
  await page.route(`**${API}/events/r-1/*/*`, (r) => {
    const found = events.find((e) => r.request().url().includes(e.instance));
    if (found === undefined) {
      return r.fulfill(json({ error: { code: 'not_found', message: 'none' } }, 404));
    }
    const panels = [
      { board: { uid: board, title: 'Charts' }, panel: { id: 'p1', title: LINE.title } },
    ];
    return r.fulfill(
      json({ ...found, stale: false, canAck: false, log: [], logTruncated: false, panels }),
    );
  });
  return asked;
}

/** The page point of a time on p1, `dy` px under the plot's bottom. */
async function pointOf(page: Page, tMs: number, dy: number): Promise<{ x: number; y: number }> {
  const frame = panel(page, 'p1').locator('[data-chart-frame][data-frame-ready="true"]');
  await expect(panel(page, 'p1').locator('[data-alert-lanes]')).toBeAttached({ timeout: 30_000 });
  await frame.scrollIntoViewIfNeeded();
  const box = await frame.boundingBox();
  const [px = 0, py = 0, pw = 0, ph = 0] =
    (await frame.getAttribute('data-plot'))?.split(',').map(Number) ?? [];
  if (box === null) throw new Error('no chart');
  return {
    x: box.x + px + ((tMs - K_FROM) / (K_TO - K_FROM)) * pw,
    y: box.y + py + ph + dy,
  };
}
const MIDDLE = (A0 + A1) / 2;
/** In the first lane, and on the row of the marks. */
const LANE = 3;
const MARK = -6;
const pathOf = (page: Page): string => new URL(page.url()).pathname;

/** #856: the kinds whose plot is cells: their marks and lanes stand under it. */
const CELLS: PanelInput[] = [
  { ...LINE, text: HIST, vis: { kind: 'heatmap' } },
  { ...LINE, vis: { kind: 'stateTimeline' } },
];
const [CELL_MARK, CELL_LANE, LOWEST] = [6, 15, -3];

test.describe('e2e:alert-chart-link (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });
  let board = '';
  test.beforeEach(async ({ request }) => {
    board = await createBoard(request, `Alert links ${crypto.randomUUID()}`, [LINE]);
  });
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, board);
  });

  test('a press on the span or its marks opens the alert, and its chart leads back', async ({
    page,
  }) => {
    const asked = await serve(page, [event(1, A0, A1)], board);
    const path = `/t/demo/alerts/history/r-1/${id(1)}/${String(A0)}`;
    for (const [t, dy] of [
      [MIDDLE, LANE],
      [A0, MARK],
      [A1, MARK],
    ] as const) {
      asked.length = 0;
      await page.goto(boardUrl(board, K_FROM, K_TO));
      const p = await pointOf(page, t, dy);
      await page.mouse.move(p.x, p.y);
      await expect(page.locator('[data-alert-tip]')).toContainText('Press for the alert');
      // Nothing is read for the marks until one is pressed.
      expect(asked).toHaveLength(0);
      await page.mouse.click(p.x, p.y);
      await expect.poll(() => pathOf(page)).toBe(path);
      expect(asked).toHaveLength(1);
    }
    // From the alert to its chart: its time is marked there.
    const links = page.getByRole('region', { name: 'Charts and rule' });
    await links.getByRole('link', { name: LINE.title }).click();
    await expect.poll(() => pathOf(page)).toBe(`/t/demo/board/${board}`);
    await expect(panel(page, 'p1')).toBeFocused();
    const line = page.getByRole('status', { name: 'Alert shown on this board' });
    await expect(line).toContainText('checkout p99, ');
    await expect(page.locator('[data-alert-focus]')).toHaveAttribute('visibility', 'visible');
    await page.goBack();
    await expect.poll(() => pathOf(page)).toBe(path);
    await page.goForward();
    await line.getByRole('link', { name: 'Back to the alert' }).click();
    await expect.poll(() => pathOf(page)).toBe(path);
  });

  test('on time bars too', async ({ page, request }) => {
    const bars = await createBoard(request, `Alert bars ${crypto.randomUUID()}`, [
      { ...LINE, vis: { kind: 'bars' } },
    ]);
    try {
      await serve(page, [event(1, A0, A1)], bars);
      await page.goto(boardUrl(bars, K_FROM, K_TO));
      const p = await pointOf(page, MIDDLE, LANE);
      await page.mouse.click(p.x, p.y);
      await expect.poll(() => pathOf(page)).toContain(`/alerts/history/r-1/${id(1)}/`);
    } finally {
      await deleteBoard(request, bars);
    }
  });

  test('on a heatmap and a state timeline', async ({ page, request }) => {
    for (const input of CELLS) {
      const cells = await createBoard(request, `Alert cells ${crypto.randomUUID()}`, [input]);
      try {
        await serve(page, [event(1, A0, A1)], cells);
        const path = `/t/demo/alerts/history/r-1/${id(1)}/${String(A0)}`;
        for (const [t, dy] of [
          [MIDDLE, CELL_LANE],
          [A0, CELL_MARK],
        ] as const) {
          await page.goto(boardUrl(cells, K_FROM, K_TO));
          const p = await pointOf(page, t, dy);
          await page.mouse.move(p.x, p.y);
          await expect(page.locator('[data-alert-tip]')).toContainText('Press for the alert');
          await page.mouse.click(p.x, p.y);
          await expect.poll(() => pathOf(page)).toBe(path);
        }
        const links = page.getByRole('region', { name: 'Charts and rule' });
        await links.getByRole('link', { name: LINE.title }).click();
        await expect.poll(() => pathOf(page)).toBe(`/t/demo/board/${cells}`);
        await expect(page.locator('[data-alert-focus]')).toHaveAttribute('visibility', 'visible');
        await expect(page.getByText('This kind of chart marks no alerts.')).toHaveCount(0);
        // The lowest row is the chart's, under a mark too.
        const low = await pointOf(page, A0, LOWEST);
        await page.mouse.click(low.x, low.y);
        await expect(aside(page)).toBeVisible();
        expect(pathOf(page)).toBe(`/t/demo/board/${cells}`);
      } finally {
        await page.unrouteAll({ behavior: 'ignoreErrors' });
        await deleteBoard(request, cells);
      }
    }
  });

  test('from an alert to a panel far down the board', async ({ page, request }) => {
    const long = await createBoard(request, `Alert far ${crypto.randomUUID()}`, [
      { ...LINE, id: 'p0', title: 'top' },
      { ...LINE, grid: [0, 80, 12, 8] },
    ]);
    try {
      await serve(page, [event(1, A0, A1)], long);
      const keys = `&alert=r-1.${id(1)}.${String(A0)}&panel=p1`;
      await page.goto(boardUrl(long, K_FROM, K_TO, keys));
      await expect(panel(page, 'p1')).toBeFocused({ timeout: 15_000 });
      await expect(panel(page, 'p1')).toBeInViewport();
      await expect(page.locator('[data-alert-focus]')).toHaveAttribute('visibility', 'visible');
    } finally {
      await deleteBoard(request, long);
    }
  });

  test('the list fails to load: the board stays, and Retry shows it (#769)', async ({ page }) => {
    await serve(page, [event(2, A0 + MIN, A1), event(1, A0, A1)], board);
    const failing = await abort(page, /\/assets\/EventPicker-[^/]+\.css$/);
    await page.goto(boardUrl(board, K_FROM, K_TO));
    await pointOf(page, MIDDLE, LANE);
    await mark(page);
    const lanes = page.getByRole('listbox', { name: 'Alert timeline' });
    await lanes.focus();
    await page.keyboard.press('Enter');
    const list = page.getByRole('dialog', { name: 'Alerts at this time' });
    await expect(list.getByRole('alert')).toContainText("couldn't be loaded");
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);
    await expect(lanes).toBeFocused();
    await page.keyboard.press('Enter');
    const retry = list.getByRole('button', { name: 'Retry' });
    await retry.focus();
    await failing.end();
    await page.keyboard.press('Enter');
    await expect(list.getByRole('link').first()).toBeFocused();
    await expectStyled(list, ['EventPicker'], ['EventPicker']);
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);
    await expect(lanes).toBeFocused();
    await expectStayed(page);
  });

  test('by keyboard, one of two at once', async ({ page }) => {
    await serve(page, [event(2, A0 + MIN, A1), event(1, A0, A1)], board);
    await page.goto(boardUrl(board, K_FROM, K_TO));
    await pointOf(page, MIDDLE, LANE);
    const lanes = page.getByRole('listbox', { name: 'Alert timeline' });
    await lanes.focus();
    await page.keyboard.press('Enter');
    const list = page.getByRole('dialog', { name: 'Alerts at this time' });
    await expect(list.getByRole('link').first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);
    await expect(lanes).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(list.getByRole('link').first()).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect.poll(() => pathOf(page)).toContain(`/alerts/history/r-1/${id(1)}/`);
  });

  test('a drag that begins on a mark zooms, and opens nothing', async ({ page }) => {
    const asked = await serve(page, [event(1, A0, A1)], board);
    await page.goto(boardUrl(board, K_FROM, K_TO));
    const [a, b] = [await pointOf(page, A0, MARK), await pointOf(page, A1 + 5 * MIN, MARK)];
    const before = page.url();
    await page.mouse.move(a.x, a.y);
    await page.keyboard.down('Shift');
    await page.mouse.down();
    await page.mouse.move(b.x, b.y, { steps: 8 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
    await expect.poll(() => page.url()).not.toBe(before);
    expect(pathOf(page)).toBe(`/t/demo/board/${board}`);
    expect(asked).toHaveLength(0);
  });

  test.describe('on a phone', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

    test('the alert’s page has the whole name of its rule when the header cuts it', async ({
      page,
    }) => {
      const title = `${RULE.title}: the checkout is slower than its objective in every region`;
      const e = event(1, A0, A1);
      const long = { ...e, rule: { ...RULE, title } };
      await serve(page, [e, { ...long, instance: id(2) }], board);
      const name = page.locator('main section').first().locator('p', { hasText: RULE.title });
      await page.goto(`/t/demo/alerts/history/r-1/${id(2)}/${String(A0)}`);
      await expect(name).toBeVisible();
      expect((await name.boundingBox())?.height).toBeGreaterThan(30);
      // A short one is in the header, once.
      await page.goto(`/t/demo/alerts/history/r-1/${id(1)}/${String(A0)}`);
      await expect(page.getByRole('heading', { level: 1, name: RULE.title })).toBeVisible();
      await expect(name).toBeHidden();
    });

    test('on a heatmap and a state timeline a finger opens the alert, not from the lowest row', async ({
      page,
      request,
    }) => {
      for (const input of CELLS) {
        const cells = await createBoard(request, `Alert cells ${crypto.randomUUID()}`, [input]);
        try {
          const asked = await serve(page, [event(1, A0, A1)], cells);
          await page.goto(boardUrl(cells, K_FROM, K_TO));
          const low = await pointOf(page, A0, LOWEST);
          await page.touchscreen.tap(low.x, low.y);
          await page.waitForTimeout(300);
          expect(asked).toHaveLength(0);
          expect(pathOf(page)).toBe(`/t/demo/board/${cells}`);
          await page.goto(boardUrl(cells, K_FROM, K_TO));
          const p = await pointOf(page, MIDDLE, CELL_LANE + 14);
          await page.touchscreen.tap(p.x, p.y);
          await expect.poll(() => pathOf(page)).toContain(`/alerts/history/r-1/${id(1)}/`);
        } finally {
          await page.unrouteAll({ behavior: 'ignoreErrors' });
          await deleteBoard(request, cells);
        }
      }
    });

    test('a finger opens the alert beside its mark too; dragging the chart does not', async ({
      page,
    }) => {
      const asked = await serve(page, [event(1, A0, A1)], board);
      await page.goto(boardUrl(board, K_FROM, K_TO));
      const cdp = await page.context().newCDPSession(page);
      const from = await pointOf(page, A0, MARK);
      const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x: number) =>
        cdp.send('Input.dispatchTouchEvent', {
          type,
          touchPoints: type === 'touchEnd' ? [] : [{ x, y: from.y }],
        });
      await touch('touchStart', from.x);
      for (let i = 1; i <= 8; i++) await touch('touchMove', from.x + i * 8);
      await touch('touchEnd', from.x + 64);
      await page.waitForTimeout(300);
      expect(asked).toHaveLength(0);
      expect(pathOf(page)).toBe(`/t/demo/board/${board}`);

      await page.goto(boardUrl(board, K_FROM, K_TO));
      // High in the plot a tap is the chart's, though the alert covers that time.
      const high = await pointOf(page, MIDDLE, -80);
      await page.touchscreen.tap(high.x, high.y);
      await page.waitForTimeout(300);
      expect(asked).toHaveLength(0);
      expect(pathOf(page)).toBe(`/t/demo/board/${board}`);
      // The Inspector, which that tap may open, covers a phone's page.
      await page.goto(boardUrl(board, K_FROM, K_TO));
      const p = await pointOf(page, MIDDLE, LANE + 16);
      await page.touchscreen.tap(p.x, p.y);
      await expect.poll(() => pathOf(page)).toContain(`/alerts/history/r-1/${id(1)}/`);
    });
  });
});

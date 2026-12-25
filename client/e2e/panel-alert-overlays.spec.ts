/**
 * `e2e:panel-alert-overlays`, part A (#526 §5; ALR-091, ALR-094, ALR-040 board panels): the board
 * overlay read answered by `page.route` on the http-mode BFF. The header badge of a line panel reads
 * "● Firing 2" in the Degraded colour and, after the rule is silenced and the board refreshed,
 * "● 🔇 Firing·Silenced 2"; the panel menu's "Alerts (2)" and the Inspector's Alerts section list
 * the same rows (state, title, severity, chip, link state); a stat panel shows its badge; a 503
 * clears every badge and row; the screens pass axe in both themes. The chart layer (lines, lanes,
 * glyphs) is part B. #530: a rule linked to p1 that the caller cannot read (the overlay read
 * filters it out) leaves no trace on the panel; Detach on a readable rule goes through the link
 * route and the server's rule loses the link. Part B (§5; ALR-092, ALR-093, T27-009 (c)): the
 * alert line and its chip, the ⚠ and ✓ marks, the firing tint behind the series, the lanes and the
 * "+n" fold, the chip opening the list at its rule, the lanes' listbox, a bars and a stat panel
 * drawing none, a failed read taking the layer, the tint and the band away, and the problem row's
 * ⚠ in the legend. Chromium only.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page, type Route } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import {
  boardUrl,
  heading,
  inspectP,
  K_FROM,
  K_TO,
  KINDS,
  P99,
  panel,
  withBoard,
} from './inspectorBoards.ts';
import type { PanelInput } from './boardApi.ts';
import { animationsDone } from './helpers';

const OVERLAYS = '**/api/dash/v1/alerting/boards/*/overlays?*';

type Rule = Record<string, unknown>;

const NO_COUNTS = {
  total: 5,
  firing: 0,
  silenced: 0,
  maintenance: 0,
  pending: 0,
  nodata: 0,
  error: 0,
};

function rule(uid: string, title: string, panelId: string, over: Rule = {}): Rule {
  return {
    uid,
    kind: 'threshold',
    for: '5m',
    title,
    severity: 'SEV2',
    paused: false,
    condition: { type: 'threshold', ref: 'A', op: 'above', value: 1.5 },
    queryRefs: ['A'],
    panels: [{ panel: panelId, refs: ['A'], link: { state: 'inSync' } }],
    state: 'normal',
    counts: NO_COUNTS,
    problem: 'exact',
    problemKeys: [],
    spans: [],
    steps: [],
    marks: [],
    truncated: false,
    ...over,
  };
}

/** The overlay route's answer: a firing (or silenced) rule and a drifted one on p1, one on the stat. */
function body(silenced: boolean): Rule {
  return {
    board: 'b',
    from: K_FROM,
    to: K_TO,
    rules: [
      rule('r-1', 'checkout p99', 'p1', {
        state: silenced ? 'silenced' : 'firing',
        counts: { ...NO_COUNTS, firing: silenced ? 0 : 3, silenced: silenced ? 3 : 0 },
      }),
      rule('r-2', 'checkout errors', 'p1', {
        severity: 'SEV3',
        panels: [{ panel: 'p1', refs: ['A'], link: { state: 'drifted', drift: 'panel' } }],
      }),
      rule('r-3', 'p99 now', 'p4'),
    ],
  };
}

/** Answers the overlay read from `state`: 200 with its body, or a 503. */
async function serve(page: Page, state: { silenced: boolean; fail: boolean }): Promise<void> {
  await page.route(OVERLAYS, async (route: Route) => {
    if (state.fail) {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            code: 'unavailable',
            message: 'unavailable',
            hint: { reason: 'store_unavailable' },
          },
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body(state.silenced)),
    });
  });
}

const badge = (page: Page, id: string) =>
  panel(page, id).getByRole('button', { name: /^Alerts: / });

/** Each row's visible text, in order. */
async function rowTexts(scope: ReturnType<Page['locator']>): Promise<string[]> {
  return scope
    .locator('[data-alert-rule]')
    .evaluateAll((els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
}

async function axeClean(page: Page): Promise<void> {
  // A change of the theme fades: in the middle of it no colour is a theme's.
  await animationsDone(page);
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  const bad = r.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
  expect(bad).toEqual([]);
}

test.describe('e2e:panel-alert-overlays (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  test('badge, list and Inspector rows; silenced after refresh; stat badge only', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    const state = { silenced: false, fail: false };
    await serve(page, state);
    await withBoard(
      page,
      request,
      'alerts A',
      KINDS,
      (uid) => boardUrl(uid, K_FROM, K_TO),
      async () => {
        const b = badge(page, 'p1');
        await expect(b).toHaveText(/● Firing 2/);
        await expect(b).toHaveAccessibleName('Alerts: Firing, 2 rules, query changed');
        await expect(b).toHaveAttribute('data-health', 'degraded');
        // The Degraded colour (T02-004): the badge's text is the state's text colour.
        const colours = await b.evaluate((el) => {
          const probe = document.createElement('span');
          probe.style.color = 'var(--degraded-text)';
          document.body.append(probe);
          const want = getComputedStyle(probe).color;
          probe.remove();
          return { got: getComputedStyle(el).color, want };
        });
        expect(colours.got).toBe(colours.want);
        await expect(badge(page, 'p4')).toHaveText(/○ Normal/);

        // The list from the menu: the ALR-094 rows.
        await panel(page, 'p1').getByRole('button', { name: 'Panel menu: p99 latency' }).click();
        await page.getByRole('menuitem', { name: 'Alerts (2)' }).click();
        const list = page.getByRole('dialog', { name: 'Alerts: p99 latency' });
        await expect(list.locator('[data-alert-rule]')).toHaveCount(2);
        const fromMenu = await rowTexts(list);
        expect(fromMenu[0]).toContain('● Firing');
        expect(fromMenu[0]).toContain('⚠ SEV2 > 1.5');
        expect(fromMenu[0]).toContain('· 5m');
        expect(fromMenu[1]).toContain('≠ Panel query changed since this alert was created');
        // A drifted row's Compare and Re-sync… open the link's dialog over the board (#674).
        await expect(list.getByRole('button', { name: 'Compare' })).toBeVisible();
        await expect(list.getByRole('button', { name: 'Re-sync…' })).toBeVisible();
        await expect(list.getByRole('link', { name: 'Open rule' }).first()).toHaveAttribute(
          'href',
          '/t/demo/alerts/rules/r-1',
        );
        for (const theme of ['dark', 'light'] as const) {
          await page.evaluate((t) => {
            document.documentElement.dataset['theme'] = t;
          }, theme);
          await axeClean(page);
        }
        await page.keyboard.press('Escape');
        await expect(list).toBeHidden();

        // The Inspector of the same panel: the same rows. The list scrolled the board; p1's plot
        // goes back clear of the sticky top bar before the click.
        await panel(page, 'p1').evaluate((el) => {
          el.scrollIntoView({ block: 'center' });
        });
        await inspectP(page);
        await expect(heading(page)).toHaveText('p99 latency');
        const section = page.locator('[data-inspector] [data-section="alerts"]');
        await expect(section.locator('[data-alert-rule]')).toHaveCount(2);
        expect(await rowTexts(section)).toEqual(fromMenu);

        // Silenced, then Refresh now: the badge follows.
        state.silenced = true;
        await page.getByRole('button', { name: 'Refresh now' }).click();
        await expect(badge(page, 'p1')).toHaveText(/● 🔇 Firing·Silenced 2/);

        // A failed read clears every badge and row at once.
        state.fail = true;
        await page.getByRole('button', { name: 'Refresh now' }).click();
        await expect(badge(page, 'p1')).toHaveCount(0);
        await expect(badge(page, 'p4')).toHaveCount(0);
        await expect(section.locator('[data-alert-rule]')).toHaveCount(0);
        await expect(page.locator('[data-board-alerts-notice]')).toHaveText(
          'Alerts could not be loaded.',
        );
      },
    );
  });
});

const RULES_API = '/api/dash/v1/alerting/rules';

/** A threshold rule over p1's query linked to the board's panel p1; returns its uid. */
async function linkedRule(request: APIRequestContext, board: string): Promise<string> {
  const r = await request.post(RULES_API, {
    data: {
      spec: {
        title: `linked ${crypto.randomUUID()}`,
        ownerTeam: 'payments',
        kind: 'threshold',
        queries: [{ ref: 'A', lang: 'promql', text: 'histogram_quantile(0.99, x)' }],
        condition: { type: 'threshold', ref: 'A', op: 'above', value: 1.5 },
        interval: '1m',
        for: '5m',
        severity: 'SEV2',
        links: [
          {
            board,
            panel: 'p1',
            refs: ['A'],
            origin: true,
            source: {
              boardVersion: 1,
              queryHash: 'sha256:7963f53dd069e91c26e85fa0a3de478e2ecf40df3ae2a58261078675437c796a',
            },
          },
        ],
      },
    },
  });
  expect(r.status()).toBe(201);
  return ((await r.json()) as { uid: string }).uid;
}

async function deleteRule(request: APIRequestContext, uid: string): Promise<void> {
  const r = await request.get(`${RULES_API}/${uid}`);
  if (r.status() !== 200) return;
  const { etag } = (await r.json()) as { etag: string };
  await request.delete(`${RULES_API}/${uid}`, { headers: { 'If-Match': `"${etag}"` } });
}

test.describe('e2e:panel-alert-overlays (#530)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  test('unreadable linked rule shows nothing', async ({ page, request }) => {
    test.setTimeout(120_000);
    const made: { uid: string | null } = { uid: null };
    // The server filters the unreadable rule out of the overlay read (T16-035): rules [].
    await page.route(OVERLAYS, async (route: Route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ board: 'b', from: K_FROM, to: K_TO, rules: [] }),
      });
    });
    try {
      await withBoard(
        page,
        request,
        'alerts unreadable',
        KINDS,
        (uid) => boardUrl(uid, K_FROM, K_TO),
        async () => {
          const uid = /\/board\/([a-z0-9-]+)/.exec(page.url())?.[1] ?? '';
          made.uid = await linkedRule(request, uid);
          await page.getByRole('button', { name: 'Refresh now' }).click();
          await expect(panel(page, 'p1').locator('[data-plot], canvas').first()).toBeVisible();
          await expect(badge(page, 'p1')).toHaveCount(0);
          await panel(page, 'p1').getByRole('button', { name: 'Panel menu: p99 latency' }).click();
          await expect(page.getByRole('menu')).toBeVisible();
          // No rule: the menu has no Alerts entry (#526 shows it from one rule up).
          await expect(page.getByRole('menuitem', { name: /^Alerts \(/ })).toHaveCount(0);
          await page.keyboard.press('Escape');
          await inspectP(page);
          await expect(heading(page)).toHaveText('p99 latency');
          await expect(page.locator('[data-inspector] [data-alert-rule]')).toHaveCount(0);
          // #526 part B draws the line and the lane from the same rules: none here.
          await expect(
            panel(page, 'p1').locator('[data-alert-line], [data-alert-lane]'),
          ).toHaveCount(0);
        },
      );
    } finally {
      if (made.uid !== null) await deleteRule(request, made.uid);
    }
  });

  test('Detach goes through the link route', async ({ page, request }) => {
    test.setTimeout(120_000);
    const made: { uid: string | null } = { uid: null };
    await page.route(OVERLAYS, async (route: Route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          board: 'b',
          from: K_FROM,
          to: K_TO,
          rules: made.uid === null ? [] : [{ ...rule1(), uid: made.uid }],
        }),
      });
    });
    try {
      await withBoard(
        page,
        request,
        'alerts detach',
        KINDS,
        (uid) => boardUrl(uid, K_FROM, K_TO),
        async () => {
          const uid = /\/board\/([a-z0-9-]+)/.exec(page.url())?.[1] ?? '';
          const ruleUid = await linkedRule(request, uid);
          made.uid = ruleUid;
          await page.getByRole('button', { name: 'Refresh now' }).click();
          await expect(badge(page, 'p1')).toHaveCount(1);
          await panel(page, 'p1').getByRole('button', { name: 'Panel menu: p99 latency' }).click();
          await page.getByRole('menuitem', { name: 'Alerts (1)' }).click();
          const list = page.getByRole('dialog', { name: 'Alerts: p99 latency' });
          await list.getByRole('button', { name: 'Detach' }).click();
          const deleted = page.waitForResponse(
            (r) => r.request().method() === 'DELETE' && r.url().includes(`/links/${uid}/p1`),
          );
          await list.getByRole('button', { name: 'Detach from this panel' }).click();
          expect((await deleted).status()).toBe(200);
          const head = await request.get(`${RULES_API}/${ruleUid}`);
          expect(((await head.json()) as { linkStatus: unknown[] }).linkStatus).toEqual([]);
        },
      );
    } finally {
      if (made.uid !== null) await deleteRule(request, made.uid);
    }
  });
});

/** The overlay of a readable linked rule on p1. */
function rule1(): Rule {
  return rule('r', 'linked rule', 'p1');
}

const H = (h: number, m: number, s = 0): number => Date.UTC(2026, 10, 19, h, m, s);
const B_FROM = H(12, 0);
const B_TO = H(13, 0);

/** p1 in seconds with display thresholds at 1.2 s and 2 s; a bars and a stat panel. */
const PART_B: PanelInput[] = [
  {
    id: 'p1',
    title: 'p99 latency',
    text: P99,
    grid: [0, 0, 8, 9],
    vis: {
      kind: 'line',
      unit: { id: 'seconds' },
      thresholds: {
        direction: 'above',
        steps: [
          { value: 1.2, state: 'watch', label: '' },
          { value: 2, state: 'degraded', label: '' },
        ],
      },
    },
  },
  { id: 'p2', title: 'p99 bars', text: P99, grid: [8, 0, 4, 9], vis: { kind: 'bars' } },
  { id: 'p4', title: 'p99 now', text: P99, grid: [0, 9, 4, 6], vis: { kind: 'stat' } },
];

const firingSpan = (from: number, to: number | null) => ({
  from,
  to,
  clipped: false,
  state: 'firing',
});

/** The part B rules: checkout p99 on p1 with four more (two folded), one on the bars, one on the stat. */
function partB(problemKey: string | null): Rule {
  return {
    board: 'b',
    from: B_FROM,
    to: B_TO,
    rules: [
      rule('r-1', 'checkout p99', 'p1', {
        state: 'firing',
        counts: { ...NO_COUNTS, firing: 3 },
        problem: 'exact',
        problemKeys: problemKey === null ? [] : [problemKey],
        spans: [firingSpan(H(12, 22), H(12, 31)), firingSpan(H(12, 40), null)],
        steps: [
          { at: H(12, 22), n: 1 },
          { at: H(12, 31), n: 0 },
          { at: H(12, 40), n: 1 },
          { at: H(12, 45), n: 3 },
        ],
        marks: [
          { at: H(12, 22), kind: 'onset' },
          { at: H(12, 31), kind: 'resolved' },
          { at: H(12, 40), kind: 'onset' },
        ],
      }),
      ...['r-2', 'r-3', 'r-4', 'r-5'].map((uid, i) =>
        rule(uid, `checkout ${String(i + 2)}`, 'p1', {
          condition: { type: 'noData', ref: 'A', over: '10m' },
        }),
      ),
      rule('r-6', 'bars rule', 'p2'),
      rule('r-7', 'stat rule', 'p4'),
    ],
  };
}

/** The raw key of shop/checkout's p99 series, as the BFF keys it. */
async function checkoutKey(request: APIRequestContext): Promise<string> {
  const r = await request.post('/api/dash/v1/query/promql/range?tenant=demo', {
    data: { query: P99, from: B_FROM, to: B_TO, width_px: 600 },
    headers: { Accept: 'application/json' },
  });
  expect(r.status()).toBe(200);
  const body = (await r.json()) as { frames?: { key: string; labels: Record<string, string> }[] };
  const s = (body.frames ?? []).find((x) => x.labels['job'] === 'shop/checkout');
  expect(s).toBeDefined();
  return s?.key ?? '';
}

/** The plot box of p1's chart: page x, y, width, height. */
async function plotBox(page: Page, id: string) {
  const frame = panel(page, id).locator('[data-chart-frame][data-frame-ready="true"]');
  const box = await frame.boundingBox();
  const [x = 0, y = 0, w = 0, h = 0] =
    (await frame.getAttribute('data-plot'))?.split(',').map(Number) ?? [];
  if (box === null) throw new Error(`no chart in ${id}`);
  return { left: box.x, top: box.y, x, y, w, h };
}

test.describe('e2e:panel-alert-overlays part B (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  test('alert line, marks, tint, lanes, list at rule, listbox, fail closed, legend', async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const key = await checkoutKey(request);
    const state = { fail: false };
    await page.route(OVERLAYS, async (route: Route) => {
      if (state.fail) {
        await route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(partB(key)),
      });
    });
    await withBoard(
      page,
      request,
      'alerts B',
      PART_B,
      (uid) => boardUrl(uid, B_FROM, B_TO),
      async () => {
        const p1 = panel(page, 'p1');
        await expect(p1.locator('[data-alert-layer]')).toHaveCount(1, { timeout: 30_000 });
        const b = await plotBox(page, 'p1');
        const xOf = (t: number): number => b.x + ((t - B_FROM) / (B_TO - B_FROM)) * b.w;

        // The line at 1.5 s: solid, one; its chip.
        await expect(p1.locator('[data-alert-line]')).toHaveCount(1);
        const axis = (await p1.locator('[data-chart-frame]').getAttribute('data-value-axis')) ?? '';
        const [min = 0, max = 1] = axis.split(',').map(Number);
        const lineY = await p1.locator('[data-alert-line]').evaluate((el) => {
          const host = el.closest('[data-chart-frame]');
          const r = el.getBoundingClientRect();
          return r.top + r.height / 2 - (host?.getBoundingClientRect().top ?? 0);
        });
        expect(Math.abs(lineY - (b.y + (1 - (1.5 - min) / (max - min)) * b.h))).toBeLessThanOrEqual(
          1.5,
        );
        expect(
          await p1
            .locator('[data-alert-line]')
            .evaluate((el) => getComputedStyle(el).borderTopStyle),
        ).toBe('solid');
        const chip = p1.getByRole('button', { name: '⚠ SEV2 > 1.5 s · 5m' });
        await expect(chip).toBeVisible();

        // ⚠ at the onsets, ✓ at the resolution.
        const marks = async (kind: string) =>
          p1
            .locator(`[data-alert-mark="${kind}"]`)
            .evaluateAll((els) => els.map((e) => Number(e.getAttribute('x'))));
        const onsets = await marks('onset');
        expect(onsets).toHaveLength(2);
        expect(Math.abs((onsets[0] ?? 0) - xOf(H(12, 22)))).toBeLessThanOrEqual(1);
        expect(Math.abs((onsets[1] ?? 0) - xOf(H(12, 40)))).toBeLessThanOrEqual(1);
        const resolved = await marks('resolved');
        expect(Math.abs((resolved[0] ?? 0) - xOf(H(12, 31)))).toBeLessThanOrEqual(1);

        // The tint behind the series: a plot pixel at 12:25 differs from one at 12:35.
        const shot = await p1.locator('[data-chart-frame]').screenshot();
        const px = await page.evaluate(
          async ({ png, points }) => {
            const img = new Image();
            img.src = `data:image/png;base64,${png}`;
            await img.decode();
            const c = document.createElement('canvas');
            c.width = img.width;
            c.height = img.height;
            const ctx = c.getContext('2d');
            if (ctx === null) return [];
            ctx.drawImage(img, 0, 0);
            return points.map((p) => [...ctx.getImageData(p[0] ?? 0, p[1] ?? 0, 1, 1).data]);
          },
          {
            png: shot.toString('base64'),
            points: [
              [Math.round(xOf(H(12, 25))), Math.round(b.y + b.h * 0.1)],
              [Math.round(xOf(H(12, 35))), Math.round(b.y + b.h * 0.1)],
            ],
          },
        );
        expect(px[0]).not.toEqual(px[1]);

        // 3 lanes and the "+2" fold.
        await expect(p1.locator('[data-alert-lane]')).toHaveCount(4);
        await expect(p1.locator('[data-alert-fold]')).toHaveText('+2');

        // Hover the second span of the first lane.
        const lanes = await p1.locator('[data-alert-lanes]').boundingBox();
        if (lanes === null) throw new Error('no lanes');
        await page.mouse.move(b.left + xOf(H(12, 50)), lanes.y + 2);
        await expect(p1.locator('[data-alert-tip]')).toContainText(
          'checkout p99 · Firing · since 12:40 · 3 firing',
        );
        await page.mouse.move(0, 0);

        // The listbox: one tab stop; →, then Enter opens the list at the rule.
        const box = p1.getByRole('listbox', { name: 'Alert timeline' });
        await box.focus();
        await page.keyboard.press('ArrowRight');
        const active = async () =>
          box.evaluate((el) => {
            const id = el.getAttribute('aria-activedescendant') ?? '';
            return document.getElementById(id)?.textContent ?? '';
          });
        expect(await active()).toBe('checkout p99, Firing, since 12:40, 3 firing');
        // Enter asks the history for the alert of the span (#793); this rule is made up, so it has none.
        await page.keyboard.press('Enter');
        const asked = page.getByRole('dialog', { name: 'Alerts at this time' });
        await expect(asked).toContainText('The history has no alert at this time.');
        await page.keyboard.press('Escape');
        await expect(asked).toBeHidden();
        const list = page.getByRole('dialog', { name: 'Alerts: p99 latency' });
        await expect(box).toBeFocused();
        expect(await active()).toBe('checkout p99, Firing, since 12:40, 3 firing');

        // The chip opens the list at its rule.
        await chip.click();
        await expect(list.locator('[data-alert-rule="r-1"]')).toBeFocused();
        await page.keyboard.press('Escape');

        // The problem row leads with ⚠ in the legend.
        await expect(p1.locator('tbody tr').filter({ hasText: '⚠' })).toHaveCount(1);
        await expect(p1.locator('tbody tr').filter({ hasText: '⚠' })).toContainText(
          'shop/checkout',
        );

        // Time bars (#646): the lane and the chip; three series are a stack, so no line. A stat: the badge only.
        const p2 = panel(page, 'p2');
        await expect(badge(page, 'p2')).toHaveCount(1);
        await expect(p2.locator('[data-alert-lane]')).toHaveCount(1);
        await expect(p2.locator('[data-alert-line]')).toHaveCount(0);
        await expect(badge(page, 'p4')).toHaveCount(1);
        await expect(
          panel(page, 'p4').locator('[data-alert-line], [data-alert-lane], [data-alert-layer]'),
        ).toHaveCount(0);

        for (const theme of ['dark', 'light'] as const) {
          await page.evaluate((t) => {
            document.documentElement.dataset['theme'] = t;
          }, theme);
          await axeClean(page);
        }

        // Full screen (r1 #3, #4): its own timeline, keys inside it; Enter opens the list over it
        // and closing the list returns to the same option, full screen still open.
        await p1.getByRole('button', { name: 'Full screen: p99 latency' }).click();
        const full = page.getByRole('dialog', { name: 'p99 latency' });
        await expect(full.locator('[data-alert-layer]')).toHaveCount(1);
        const fullBox = full.getByRole('listbox', { name: 'Alert timeline' });
        await fullBox.focus();
        await page.keyboard.press('ArrowRight');
        const fullActive = async () =>
          fullBox.evaluate((el) => {
            const o = document.getElementById(el.getAttribute('aria-activedescendant') ?? '');
            return { inside: o?.closest('[role="listbox"]') === el, text: o?.textContent ?? '' };
          });
        expect(await fullActive()).toEqual({
          inside: true,
          text: 'checkout p99, Firing, since 12:40, 3 firing',
        });
        await page.keyboard.press('Enter');
        const fullList = page.getByRole('dialog', { name: 'Alerts at this time' });
        await expect(fullList).toContainText('The history has no alert at this time.');
        await page.keyboard.press('Escape');
        await expect(fullList).toBeHidden();
        await expect(full).toBeVisible();
        await expect(fullBox).toBeFocused();
        expect((await fullActive()).text).toBe('checkout p99, Firing, since 12:40, 3 firing');
        await page.keyboard.press('Escape');
        await page.keyboard.press('Escape');
        await expect(full).toBeHidden();

        // A failed read: the layer, the tint and the band go.
        const before = await plotBox(page, 'p1');
        state.fail = true;
        await page.getByRole('button', { name: 'Refresh now' }).click();
        await expect(p1.locator('[data-alert-layer]')).toHaveCount(0);
        await expect.poll(async () => (await plotBox(page, 'p1')).h).toBe(before.h + 21);
        await expect(p1.locator('tbody tr').filter({ hasText: '⚠' })).toHaveCount(0);
      },
    );
  });
});

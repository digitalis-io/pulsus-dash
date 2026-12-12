/**
 * `e2e:panel-alert-overlays`, part A (#526 §5; ALR-091, ALR-094, ALR-040 board panels): the board
 * overlay read answered by `page.route` on the http-mode BFF. The header badge of a line panel reads
 * "● Firing 2" in the Degraded colour and, after the rule is silenced and the board refreshed,
 * "● 🔇 Firing·Silenced 2"; the panel menu's "Alerts (2)" and the Inspector's Alerts section list
 * the same rows (state, title, severity, chip, link state); a stat panel shows its badge; a 503
 * clears every badge and row; the screens pass axe in both themes. The chart layer (lines, lanes,
 * glyphs) is part B. #530: a rule linked to p1 that the caller cannot read (the overlay read
 * filters it out) leaves no trace on the panel; Detach on a readable rule goes through the link
 * route and the server's rule loses the link. Chromium only.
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
  panel,
  withBoard,
} from './inspectorBoards.ts';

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

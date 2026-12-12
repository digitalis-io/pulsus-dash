/**
 * `e2e:rule-drift-resync` (#674 §5; ALR-096 AC 1–4, ALR-097 AC 5–6): a rule linked to a board panel
 * on the http-mode BFF, its Postgres and the PulsusDB fake. A board save that changes the panel's
 * query leaves the rule alone and marks the link drifted (≠ on the badge, the row's message);
 * Compare shows the per-ref diff; Re-sync… shows the before and after previews and saves the panel's
 * queries as the rule's next version, after which the link is in sync on the badge, the row and the
 * drawer chip. A LogQL panel query re-syncs as LogQL, the same text the after preview sent. A legend
 * or threshold change never drifts; a removed panel unlinks the rule without changing or pausing
 * it, and the earlier spec saved back brings it into sync; a copy of the board carries no rule. The
 * dialog passes axe in both themes. Chromium only.
 */
import { expect, test, type APIRequestContext, type Page, type Request } from '@playwright/test';
import { queryHash } from '../src/alerts/links/hash.ts';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard, panelSpec, type PanelInput } from './boardApi.ts';
import {
  axeBothThemes,
  boardVersion,
  deleteRules,
  RULES_API,
  type WireRule,
} from './alertAuthoring.ts';

const FROM = Date.UTC(2026, 0, 1, 0, 0);
const TO = Date.UTC(2026, 0, 1, 1, 0);
const WINDOW = `from=${encodeURIComponent(new Date(FROM).toISOString())}&to=${encodeURIComponent(new Date(TO).toISOString())}&refresh=off`;

const RATE5 = 'rate(queries_select_rate[5m])';
const RATE1 = 'rate(queries_select_rate[1m])';
const LOGQL = 'sum(rate({app="x"}[1m]))';

/** The board's p-1 over `text` (`lang`), with extra `vis` members. */
const p1 = (
  title: string,
  text: string,
  lang: 'promql' | 'logql' = 'promql',
  vis: Record<string, unknown> = {},
): PanelInput => ({
  id: 'p-1',
  title,
  text,
  lang,
  grid: [0, 0, 8, 12],
  vis: { kind: 'line', ...vis },
});

/** Saves the board's panels as its next version through the boards API. */
async function saveBoard(
  request: APIRequestContext,
  uid: string,
  title: string,
  panels: readonly PanelInput[],
): Promise<void> {
  const head = await request.get(`${BOARDS_API}/${uid}`);
  const { etag } = (await head.json()) as { etag: string };
  const r = await request.put(`${BOARDS_API}/${uid}`, {
    headers: { 'If-Match': `"${etag}"` },
    data: { spec: { title, panels: panels.map(panelSpec), sections: [] } },
  });
  expect(r.status()).toBe(200);
}

async function getRule(
  request: APIRequestContext,
  uid: string,
): Promise<WireRule & { paused: boolean }> {
  const r = await request.get(`${RULES_API}/${uid}`);
  expect(r.status()).toBe(200);
  return (await r.json()) as WireRule & { paused: boolean };
}

async function openBoard(page: Page, board: string): Promise<void> {
  await page.goto(`/t/demo/board/${board}?${WINDOW}`);
  await page.locator('html[data-shell-ready="true"]').waitFor();
}

/** The panel's alert rows, from its menu's "Alerts (n)". */
async function openRows(page: Page, title: string) {
  const p = page.locator('[data-panel-id="p-1"]');
  await p.getByRole('button', { name: `Panel menu: ${title}` }).click();
  await page.getByRole('menuitem', { name: /^Alerts \(/ }).click();
  return page.getByRole('dialog', { name: `Alerts: ${title}` });
}

test.describe('e2e:rule-drift-resync', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  test('drift mark, Compare, Re-sync, unlinked and copies', async ({ page, request }) => {
    test.setTimeout(240_000);
    const title = `Drift ${crypto.randomUUID().slice(0, 8)}`;
    const boardTitle = `Drift board ${crypto.randomUUID().slice(0, 8)}`;
    let board: string | null = null;
    let copy: string | null = null;
    const made: string[] = [];
    try {
      board = await createBoard(request, boardTitle, [p1(title, RATE5)]);
      const v = await boardVersion(request, board);
      const created = await request.post(RULES_API, {
        data: {
          spec: {
            title,
            ownerTeam: 'payments',
            kind: 'threshold',
            queries: [{ ref: 'A', lang: 'promql', text: RATE5 }],
            condition: { type: 'threshold', ref: 'A', op: 'above', value: 1.5 },
            interval: '1m',
            for: '5m',
            severity: 'SEV2',
            links: [
              {
                board,
                panel: 'p-1',
                refs: ['A'],
                origin: true,
                source: {
                  boardVersion: v,
                  queryHash: queryHash([{ ref: 'A', lang: 'promql', text: RATE5 }], ['A']),
                },
              },
            ],
          },
        },
      });
      expect(created.status()).toBe(201);
      const rule = (await created.json()) as WireRule;
      made.push(rule.uid);
      const facets0 = (await (
        await request.get(`${RULES_API}?q=${encodeURIComponent(title)}`)
      ).json()) as {
        facets: { linked: number; standalone: number };
      };

      // (1) The panel's query changes: the rule stays, the link drifts.
      await saveBoard(request, board, boardTitle, [p1(title, RATE1)]);
      expect((await getRule(request, rule.uid)).spec.queries[0]?.text).toBe(RATE5);
      await openBoard(page, board);
      const p = page.locator('[data-panel-id="p-1"]');
      const badge = p.getByRole('button', { name: /^Alerts: / });
      await expect(badge).toContainText('≠');
      let rows = await openRows(page, title);
      await expect(rows).toContainText('Panel query changed since this alert was created');

      // (2) Compare: the per-ref diff.
      await rows.getByRole('button', { name: 'Compare' }).click();
      const dialog = page.getByRole('dialog', { name: /^Compare · / });
      await expect(dialog.locator('[data-ref="A"] del')).toHaveText('5m');
      await expect(dialog.locator('[data-ref="A"] ins')).toHaveText('1m');
      await axeBothThemes(page);

      // (3) Re-sync…: the previews and the confirm.
      await dialog.getByRole('button', { name: 'Re-sync…' }).click();
      const resync = page.getByRole('dialog', { name: /^Re-sync · / });
      await expect(resync.getByText(`Before · v${String(rule.version)}`)).toBeVisible();
      await expect(resync.getByText(`After · v${String(rule.version + 1)}`)).toBeVisible();
      await axeBothThemes(page);
      await resync.getByRole('button', { name: `Re-sync to v${String(rule.version + 1)}` }).click();
      await expect(resync).toBeHidden();
      const synced = await getRule(request, rule.uid);
      expect(synced.version).toBe(rule.version + 1);
      expect(synced.spec.queries[0]?.text).toBe(RATE1);
      expect(synced.spec.links?.[0]?.source.boardVersion).toBe(v + 1);
      await expect(badge).not.toContainText('≠');
      rows = await openRows(page, title);
      await expect(rows).toContainText('In sync');
      await rows.getByRole('button', { name: 'Edit' }).click();
      const drawer = page.getByRole('dialog', { name: `Edit alert · ${title}` });
      await expect(drawer.locator('[data-link-chip]')).toContainText('In sync');
      await drawer.getByRole('button', { name: 'Cancel' }).click();
      await expect(drawer).toBeHidden();

      // (3b) The panel turns to LogQL: re-synced as LogQL, as the after preview sent it.
      await saveBoard(request, board, boardTitle, [p1(title, LOGQL, 'logql')]);
      const previews: Request[] = [];
      page.on('request', (r) => {
        if (r.method() === 'POST' && r.url().endsWith('/alerting/rules/preview')) previews.push(r);
      });
      await openBoard(page, board);
      await expect(badge).toContainText('≠');
      rows = await openRows(page, title);
      await rows.getByRole('button', { name: 'Re-sync…' }).click();
      const toLogs = page.getByRole('dialog', { name: /^Re-sync · / });
      const confirm = toLogs.getByRole('button', {
        name: `Re-sync to v${String(rule.version + 2)}`,
      });
      await expect(confirm).toBeEnabled();
      await expect
        .poll(() => previews.filter((r) => r.postData()?.includes('logql') === true).length)
        .toBeGreaterThan(0);
      await confirm.click();
      await expect(toLogs).toBeHidden();
      const logs = await getRule(request, rule.uid);
      const sent = previews
        .map(
          (r) =>
            JSON.parse(r.postData() ?? '{}') as {
              draft: { queries: { ref: string; lang: string; text: string }[] };
            },
        )
        .find((b) => b.draft.queries[0]?.lang === 'logql');
      expect(logs.spec.queries[0]).toMatchObject({ ref: 'A', lang: 'logql', text: LOGQL });
      expect(sent?.draft.queries[0]).toMatchObject({
        lang: logs.spec.queries[0]?.lang,
        text: logs.spec.queries[0]?.text,
      });

      // (4) A legend and thresholds change never drifts.
      await saveBoard(request, board, boardTitle, [
        p1(title, LOGQL, 'logql', {
          legendFormat: '{{job}}',
          thresholds: { direction: 'above', steps: [{ value: 1, state: 'watch', label: 'warn' }] },
        }),
      ]);
      await openBoard(page, board);
      await expect(badge).toBeVisible();
      await expect(badge).not.toContainText('≠');

      // (5) The panel removed: unlinked, the rule unchanged and running; the spec back: in sync.
      const before = await getRule(request, rule.uid);
      await saveBoard(request, board, boardTitle, [
        { id: 'p-2', title: 'Other', text: 'up', grid: [0, 0, 8, 12], vis: { kind: 'line' } },
      ]);
      const after = await getRule(request, rule.uid);
      expect([after.version, after.paused]).toEqual([before.version, false]);
      await page.goto(`/t/demo/alerts/rules?q=${encodeURIComponent(title)}`);
      await expect(page.locator('[data-link="unlinked"]')).toContainText(
        'Unlinked · panel removed',
      );
      await saveBoard(request, board, boardTitle, [p1(title, LOGQL, 'logql')]);
      await openBoard(page, board);
      await expect(badge).toBeVisible();
      await expect(badge).not.toContainText('≠');

      // (6) A copy of the board carries no rule.
      copy = await createBoard(request, `${boardTitle} copy`, [p1(title, LOGQL, 'logql')]);
      const overlays = page.waitForResponse(
        (r) => r.url().includes(`/alerting/boards/${copy ?? ''}/overlays`) && r.status() === 200,
      );
      await openBoard(page, copy);
      const read = (await (await overlays).json()) as { rules: unknown[] };
      expect(read.rules).toEqual([]);
      await expect(page.getByRole('heading', { level: 3, name: title })).toBeVisible();
      await expect(
        page.locator('[data-panel-id="p-1"]').getByRole('button', { name: /^Alerts: / }),
      ).toHaveCount(0);
      const facets1 = (await (
        await request.get(`${RULES_API}?q=${encodeURIComponent(title)}`)
      ).json()) as {
        facets: { linked: number; standalone: number };
      };
      expect(facets1.facets.linked + facets1.facets.standalone).toBe(
        facets0.facets.linked + facets0.facets.standalone,
      );
    } finally {
      await deleteRules(request, made);
      await deleteBoard(request, copy);
      await deleteBoard(request, board);
    }
  });
});

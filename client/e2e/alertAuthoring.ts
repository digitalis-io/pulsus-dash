/**
 * Shared by the chart alert authoring specs (#527 §5): rules through the rules API, the owner team
 * the drawer starts with, and axe in both themes.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { animationsDone } from './helpers.ts';

export const RULES_API = '/api/dash/v1/alerting/rules';

export interface WireRule {
  uid: string;
  title: string;
  version: number;
  etag: string;
  severity: string;
  spec: {
    title: string;
    kind?: string;
    severity: string;
    for: string;
    queries: { ref: string; lang: string; text: string; planStepMs?: number }[];
    condition: {
      type: string;
      ref?: string;
      op?: string;
      value?: number;
      objective?: number;
      windows?: { long: string; short: string; factor: number }[];
    };
    filters?: { label: string; value: string }[];
    links?: {
      board: string;
      panel: string;
      refs: string[];
      origin: boolean;
      source: { boardVersion: number; queryHash: string };
    }[];
  };
}

/** The rules whose title holds `q` (the list's search), each read in full. */
export async function rulesTitled(request: APIRequestContext, q: string): Promise<WireRule[]> {
  const r = await request.get(`${RULES_API}?q=${encodeURIComponent(q)}`);
  expect(r.status()).toBe(200);
  const { items } = (await r.json()) as { items: { uid: string }[] };
  const out: WireRule[] = [];
  for (const it of items) {
    const g = await request.get(`${RULES_API}/${it.uid}`);
    expect(g.status()).toBe(200);
    out.push((await g.json()) as WireRule);
  }
  return out;
}

export async function deleteRules(
  request: APIRequestContext,
  uids: readonly string[],
): Promise<void> {
  for (const uid of uids) {
    const r = await request.get(`${RULES_API}/${uid}`);
    if (r.status() !== 200) continue;
    const { etag } = (await r.json()) as WireRule;
    await request.delete(`${RULES_API}/${uid}`, { headers: { 'If-Match': `"${etag}"` } });
  }
}

/** The drawer's owner team before the page loads: the team last saved in this browser. */
export async function presetOwnerTeam(page: Page, team = 'payments'): Promise<void> {
  await page.addInitScript((t) => {
    localStorage.setItem('pulsus-dash.alerts.ownerTeam', t);
  }, team);
}

/** A board's head version through the boards API. */
export async function boardVersion(request: APIRequestContext, uid: string): Promise<number> {
  const r = await request.get(`/api/dash/v1/boards/${uid}`);
  expect(r.status()).toBe(200);
  return ((await r.json()) as { version: number }).version;
}

/** No serious or critical axe violation in the dark and the light theme. */
export async function axeBothThemes(page: Page): Promise<void> {
  for (const theme of ['dark', 'light'] as const) {
    await page.evaluate((t) => {
      document.documentElement.dataset['theme'] = t;
    }, theme);
    // The controls' colours change over a transition: measured during it, their contrast is wrong.
    await animationsDone(page);
    const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    const bad = r.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
    expect(bad, theme).toEqual([]);
  }
}

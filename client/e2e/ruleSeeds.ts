/**
 * Rules for the stub (`pulsus-dash.stub.rules`, `.ruleStates`), for the list's own specs: of each severity and kind, in most
 * states, with and without a board, one with a long team and a board that is gone, and one that is managed from its source.
 */
import type { Page } from '@playwright/test';
import { T } from './helpers.ts';

const RULES = [
  ['Checkout errors over budget', 'payments'],
  ['Queue grows', 'storefront'],
  ['Disk nearly full', 'platform'],
  ['Certificate runs out', 'platform'],
  ['No traffic from the edge', 'storefront'],
  ['Backup is late', 'data'],
  ['Login latency', 'payments'],
  ['Replication lag', 'data'],
  ['Nodes not ready', 'platform-infrastructure'],
  ['Errors of the shared gateway', 'platform'],
] as const;

export const ruleSeeds = RULES.map(([title, ownerTeam], i) => {
  const isAbsence = i === 4;
  return {
    title,
    ownerTeam,
    kind: isAbsence ? 'absence' : 'threshold',
    queries: [{ ref: 'A', lang: 'promql', text: 'up' }],
    condition: isAbsence
      ? { type: 'noData', ref: 'A', over: '5m' }
      : { type: 'threshold', ref: 'A', op: 'above', value: 1 },
    interval: '1m',
    for: '5m',
    severity: `SEV${String((i % 4) + 1)}`,
    ...(i % 3 === 0 || i === 8
      ? {
          links: [
            {
              board: i === 8 ? 'gone' : 'b-1',
              panel: 'p-1',
              refs: ['A'],
              origin: true,
              source: { boardVersion: 1, queryHash: `sha256:${'0'.repeat(64)}` },
            },
          ],
        }
      : {}),
  };
});

/** What each was found in, in their order. */
const STATES = [
  { state: 'firing', counts: { firing: 3 } },
  { state: 'pending', counts: { pending: 2 } },
  { state: 'normal' },
  { state: 'nodata', counts: { nodata: 1 } },
  { state: 'normal' },
  { state: 'error', counts: { error: 1 } },
  { state: 'normal' },
  {
    state: 'firing',
    counts: { firing: 1 },
    lastEvalStatus: 'noData',
    dataStopped: { count: 1, since: T - 20 * 60_000 },
  },
  { state: 'normal' },
  { state: 'normal', managedBy: 'git:ops' },
].map((s, i) => ({ lastEvalAt: T - (20 + i) * 1000, lastEvalStatus: 'ok', ...s }));

export async function seedRules(page: Page): Promise<void> {
  await page.addInitScript(
    ([rules, states]) => {
      localStorage.setItem('pulsus-dash.stub.rules', rules);
      localStorage.setItem('pulsus-dash.stub.ruleStates', states);
    },
    [JSON.stringify(ruleSeeds), JSON.stringify(STATES)] as const,
  );
}

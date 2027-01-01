/** Rules for the stub (`pulsus-dash.stub.rules`): of each severity and kind, with and without a board, for the list's own specs. */
import type { Page } from '@playwright/test';

const RULES = [
  ['Checkout errors over budget', 'payments'],
  ['Queue grows', 'storefront'],
  ['Disk nearly full', 'platform'],
  ['Certificate runs out', 'platform'],
  ['No traffic from the edge', 'storefront'],
  ['Backup is late', 'data'],
  ['Login latency', 'payments'],
  ['Replication lag', 'data'],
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
    ...(i % 3 === 0
      ? {
          links: [
            {
              board: 'b-1',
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

export async function seedRules(page: Page): Promise<void> {
  await page.addInitScript((s) => {
    localStorage.setItem('pulsus-dash.stub.rules', s);
  }, JSON.stringify(ruleSeeds));
}

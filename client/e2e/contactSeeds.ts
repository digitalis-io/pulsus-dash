/**
 * Contact points and routes for the stub (`pulsus-dash.stub.contactPoints`, `.policy`), for the specs of their lists: a default,
 * a long name, several kinds, one whose last message failed, one that is off, and routes inside a route.
 */
import type { Page } from '@playwright/test';
import { T } from './helpers.ts';

const HOUR = 3_600_000;
const at = (hours: number): string => new Date(T - hours * HOUR).toISOString();
const set = { set: true, last4: 'a1b2', rotated_at: at(900) };

const point = (
  uid: string,
  name: string,
  kinds: readonly string[],
  hours: number,
  over: object = {},
) => ({
  uid,
  name,
  isDefault: false,
  isFallback: false,
  isHeartbeat: false,
  version: 3,
  etag: '3',
  createdAt: at(900),
  updatedAt: at(hours),
  delivery: { retries: 5, timeoutSeconds: 10, sendResolved: true },
  templates: {},
  integrations: kinds.map((kind, i) => ({
    uid: `${kind}-${String(i)}`,
    kind,
    disabled: false,
    settings: { url: set },
  })),
  limitsState: 'active',
  ...over,
});

const health = (failed: readonly string[]) => ({
  windowSeconds: 3600,
  state: 'degraded',
  successRatio: 0.5,
  delivered: 4,
  failed: 4,
  unsent: 4,
  lastDeliveredAt: T - HOUR,
  lastFailedAt: T - HOUR / 2,
  week: {
    sent: 40,
    failed: 4,
    integrations: failed.map((uid) => ({ uid, sent: 20, failed: 4, lastFailed: true })),
  },
});

const routes = (n: number) => ({
  routes: Array.from({ length: n }, (_, i) => ({
    routeId: `r${String(i)}`,
    name: '',
    path: ['', ''],
  })),
});

export const contactSeeds = [
  point('ops', 'Ops webhook', ['webhook'], 2, { isDefault: true }),
  point('payments', 'Payments on call', ['pagerduty', 'slack'], 30),
  point(
    'platform',
    'Platform infrastructure, out of hours and at weekends',
    ['pagerduty', 'email', 'teams', 'jira'],
    400,
    { isHeartbeat: true, managedBy: 'terraform' },
  ),
  point('search', 'Search chat', ['slack', 'email'], 50, { health: health(['slack-0']) }),
  point('pager', 'Night pager', ['email'], 700, {
    integrations: [{ uid: 'email-0', kind: 'email', disabled: true, settings: {} }],
  }),
] as const;

const matchers = (name: string, value: string) => [{ name, op: '=', value }];
const policy = {
  groupBy: ['alertname'],
  routes: [
    {
      name: 'Payments',
      matchers: matchers('team', 'payments'),
      receiver: 'payments',
      routes: [{ matchers: matchers('severity', 'SEV1'), receiver: 'pager' }],
    },
    {
      matchers: [...matchers('team', 'platform-infrastructure'), ...matchers('region', 'eu-west')],
      receiver: 'platform',
      continue: true,
    },
    { matchers: matchers('team', 'storefront'), receiver: 'search' },
  ],
  inhibitRules: [
    {
      name: 'Cluster down',
      sourceMatchers: matchers('alertname', 'Nodes not ready'),
      targetMatchers: matchers('team', 'platform-infrastructure'),
      equal: ['cluster'],
    },
  ],
};

/** `more`: besides `contactSeeds`. */
export async function seedContacts(page: Page, ...more: readonly object[]): Promise<void> {
  await page.addInitScript(
    ([points, tree]) => {
      localStorage.setItem('pulsus-dash.stub.contactPoints', points);
      localStorage.setItem('pulsus-dash.stub.policy', tree);
    },
    [
      JSON.stringify({
        points: [...contactSeeds, ...more],
        used: { payments: routes(1), platform: routes(12), search: routes(1), pager: routes(1) },
      }),
      JSON.stringify(policy),
    ] as const,
  );
}

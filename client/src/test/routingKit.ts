/** A policy, contact points and answers for the tests of #764. */
import { act } from '@testing-library/react';
import type { StubRouting } from '../api/stub/routing';
import { StubApi } from '../api/StubApi';
import type {
  Destination,
  PolicyRoute,
  PolicyTree,
  RoutingDestinations,
  RuleDestination,
} from '../api/types';
import { integration, point } from './contactsKit';
import { renderApp } from './renderApp';

export const matcher = (name: string, value: string) => ({ name, op: '=' as const, value });

export const route = (team: string, over: PolicyRoute = {}): PolicyRoute => ({
  matchers: [matcher('team', team)],
  continue: false,
  routes: [],
  ...over,
});

export const TREE: PolicyTree = {
  groupBy: ['alertname'],
  routes: [
    route('payments', {
      receiver: 'payments',
      routes: [{ matchers: [matcher('severity', 'SEV1')], receiver: 'pager', routes: [] }],
    }),
    route('search', { name: 'Search', receiver: 'search', continue: true }),
    route('infra', { receiver: 'ops' }),
  ],
};

/** Ops (the default), payments, search and pager, whose only integration is off. */
export const POINTS = [
  point({
    uid: 'ops',
    name: 'Ops webhook',
    isDefault: true,
    integrations: [integration('w', 'webhook')],
  }),
  point({ uid: 'payments', name: 'payments-oncall' }),
  point({ uid: 'search', name: 'search-chat', integrations: [integration('t', 'teams')] }),
  point({
    uid: 'pager',
    name: 'Pager',
    integrations: [{ ...integration('e', 'email'), disabled: true }],
  }),
];

export const to = (uid: string | null, over: Partial<Destination> = {}): Destination => ({
  at: [],
  routeId: `to-${String(uid)}`,
  routeName: '',
  ownerOfOrigin: false,
  certain: true,
  contactPoint: uid === null ? null : { uid, name: POINTS.find((p) => p.uid === uid)?.name ?? uid },
  ...over,
});

/** A changed rule: it moves when it depends on nothing. */
export const moved = (
  title: string,
  now: Destination[],
  next: Destination[],
  depends: string[] = [],
): RuleDestination => ({ uid: title, title, labels: {}, depends, now, next });

/** An answer's counts from its rules. */
export function answerOf(rules: RuleDestination[]): Partial<RoutingDestinations> {
  const sure = rules.filter((r) => r.depends.length === 0).length;
  return {
    rules,
    moved: sure,
    mayMove: rules.length - sure,
    nobody: rules.filter((r) => r.next?.some((d) => d.nobody !== undefined)).length,
  };
}

/** The user comes back to this browser tab from another one. */
export const comeBack = (): void => {
  act(() => {
    window.dispatchEvent(new Event('visibilitychange'));
  });
};

export interface RoutingKit extends ReturnType<typeof renderApp> {
  readonly api: StubApi;
  readonly routing: StubRouting;
}

export const ROUTING = '/t/demo/alerts/routing';

/** The page over `tree`, saved as v8 (null: nothing was ever saved). */
export async function openRouting(
  tree: PolicyTree | null = TREE,
  url = ROUTING,
  before: (r: StubRouting, api: StubApi) => void = () => undefined,
  points = POINTS,
): Promise<RoutingKit> {
  // jsdom has no layout to scroll.
  Element.prototype.scrollIntoView = () => undefined;
  const api = new StubApi();
  (await api.contacts()).reset(points);
  const routing = await api.routing();
  if (tree !== null) routing.reset(tree, 8);
  before(routing, api);
  return { ...renderApp(url, { api }), api, routing };
}

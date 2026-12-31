/** The app over a stub with a few running alerts and silences, for the tests of silences. */
import type { QueryClient } from '@tanstack/react-query';
import { screen, within } from '@testing-library/react';
import { alertEvent } from '../api/stub/events';
import type { StubSilenceSeed } from '../api/stub/silences';
import { StubApi } from '../api/StubApi';
import type { AlertEvent, ApiError } from '../api/types';
import { renderApp, T } from './renderApp';
import { seedWith } from './seeds';

export const MIN = 60_000;
export const HOUR = 60 * MIN;
const id = (n: number): string => n.toString(16).padStart(32, '0');
const host = (n: number, name: string, region: string): AlertEvent =>
  alertEvent(T - n * MIN, {
    rule: { uid: 'host-down', title: 'Host is down', deleted: false },
    instance: id(n),
    severity: 'SEV1',
    labels: { region, host: name },
  });

export const EVENTS: readonly AlertEvent[] = [
  host(4, 'web-21', 'ap-south'),
  host(5, 'web-22', 'ap-south'),
  host(6, 'web-31', 'eu-west'),
  alertEvent(T - 9 * MIN, {
    rule: { uid: 'disk-full', title: 'Disk will be full', deleted: false },
    instance: id(20),
    labels: { region: 'eu-west', host: 'db-04' },
  }),
  alertEvent(T - 11 * MIN, {
    rule: { uid: 'no-traffic', title: 'No traffic', deleted: false },
    instance: id(30),
    state: 'nodata',
    isPlaceholder: true,
    labels: {},
  }),
  ...['a', 'b', 'c', 'd'].map((n, i) =>
    alertEvent(T - (30 + i) * MIN, {
      rule: { uid: `quiet-${n}`, title: `Quiet ${n}`, deleted: false },
      instance: id(40 + i),
      end: T - 20 * MIN,
      endedBy: 'resolved',
    }),
  ),
];

/** `permissions`: what the role holds; absent: all. */
export async function openSilences(
  path: string,
  o: {
    readonly silences?: readonly StubSilenceSeed[];
    readonly permissions?: readonly string[];
    readonly timeZone?: string;
    readonly now?: () => number;
    /** The server's clock, when the browser's is wrong. */
    readonly serverNow?: () => number;
    /** Reading the list fails from the start. */
    readonly unread?: ApiError;
    readonly queryClient?: QueryClient;
  } = {},
) {
  const now = o.now ?? (() => T);
  const seed = seedWith();
  if (o.permissions !== undefined) seed.session.permissions = o.permissions;
  const api = new StubApi(seed, o.serverNow ?? now);
  (await api.events()).reset([...EVENTS]);
  const stub = await api.silences();
  stub.seed(o.silences ?? []);
  if (o.unread !== undefined) stub.failure.list = o.unread;
  const app = renderApp(`/t/demo/alerts/${path}`, {
    api,
    now,
    ...(o.queryClient === undefined ? {} : { queryClient: o.queryClient }),
    ...(o.timeZone === undefined ? {} : { timeZone: o.timeZone }),
  });
  return { ...app, api, stub };
}

export const card = (name: string) => within(screen.getByRole('region', { name }));
export const VIEWER = ['alert.rule.read'];

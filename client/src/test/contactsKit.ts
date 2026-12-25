/** Contact points for the tests of #763: one full read view per kind, and a point around them. */
import type { components } from '../api/gen/schema';
import type { ContactPoint } from '../api/types';

type Integration = ContactPoint['integrations'][number];
type Status = components['schemas']['SecretStatus'];

export const saved = (last4?: string, at = '2026-12-01T10:00:00Z'): Status => ({
  set: true,
  ...(last4 === undefined ? {} : { last4 }),
  rotated_at: at,
});

/** Every member the server's read view of each kind can have. */
export const FULL: Readonly<Record<string, Record<string, unknown>>> = {
  slack: { url: saved('3f9a') },
  teams: { url: saved() },
  pagerduty: {
    routingKey: saved('5678'),
    region: 'eu',
    severity: 'critical',
    customDetails: [
      { key: 'team', value: 'sre' },
      { key: 'note', value: '' },
    ],
  },
  incidentio: {
    url: 'https://api.incident.io/v2/alert_events/http/01J8Z3K4M5N6P7Q8R9S0T1V2W3',
    token: saved('3f9a'),
  },
  jira: {
    deployment: 'cloud',
    url: 'https://your-site.example.test',
    email: 'alerts@example.test',
    token: saved('3f9a'),
    project: 'OPS',
    issueType: 'Task',
    resolvedStatus: 'Done',
    priority: 'none',
    extraFields: [
      { key: 'customfield_10042', value: '{"value": "Platform"}' },
      { key: 'duedate', value: '2027-01-31' },
    ],
    binding: 'v1:cd',
  },
  email: {
    host: 'smtp.example.test',
    port: 465,
    security: 'tls',
    from: 'Alerts <alerts@example.test>',
    to: ['"Lee, Sam" <sam@example.test>', 'oncall@example.test'],
    cc: ['cc@example.test'],
    auth: { username: 'mailer', password: saved(), relay: 'v2:ab' },
    tls: { caCertPem: 'PEM\n', serverName: 'smtp.example.test' },
    helo: 'dash.example.test',
    digest: { severities: ['SEV3', 'SEV4'], intervalSeconds: 3600 },
  },
  webhook: {
    url: saved('beef'),
    method: 'PUT',
    maxAlerts: 50,
    headers: [
      { name: 'X-Team', value: 'sre' },
      { name: 'X-Key', secretValue: saved() },
    ],
    auth: {
      kind: 'oauth2',
      tokenUrl: 'https://id.example.test/token',
      clientId: 'dash',
      clientSecret: saved(),
      scopes: ['a', 'b'],
      audience: 'alerts',
      clientAuth: 'body',
      binding: 'v1:cd',
    },
    signing: { secret: saved(), header: 'X-Sig', timestampHeader: 'X-Ts' },
    tls: {
      caCertPem: 'PEM',
      serverName: 'hooks.example.test',
      clientCert: saved(),
      clientKey: saved(),
      clientCertNotAfter: '2027-01-01T00:00:00Z',
    },
    urlScheme: 'https',
  },
  push: {
    subscription: { endpoint: saved('e0e0'), keys: { p256dh: saved('d0d0'), auth: saved('a0a0') } },
    ttlSeconds: 60,
    urgency: 'high',
  },
};

export function integration(
  uid: string,
  kind: string,
  settings: Record<string, unknown> = FULL[kind] ?? {},
  extra: Record<string, unknown> = {},
): Integration {
  return { uid, kind, disabled: false, settings, ...extra } as unknown as Integration;
}

export function point(over: Partial<ContactPoint> & Record<string, unknown> = {}): ContactPoint {
  return {
    uid: 'payments',
    name: 'Payments',
    isDefault: false,
    isFallback: false,
    isHeartbeat: false,
    version: 7,
    etag: '7',
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T10:00:00Z',
    delivery: { retries: 5, timeoutSeconds: 10, sendResolved: true },
    templates: {},
    integrations: [integration('s1', 'slack')],
    limitsState: 'active',
    ...over,
  };
}

type Health = NonNullable<ContactPoint['health']>;
type WeekRow = NonNullable<Health['week']>['integrations'][number];

/** A contact point's health (#765): the last hour's numbers, and its last 7 days. */
export const health = (
  hour: { readonly delivered: number; readonly failed: number; readonly unsent?: number },
  week?: Partial<NonNullable<Health['week']>>,
): Health => ({
  windowSeconds: 3600,
  state: hour.failed > 0 ? 'failing' : hour.delivered > 0 ? 'healthy' : 'unknown',
  successRatio: null,
  lastDeliveredAt: null,
  lastFailedAt: null,
  unsent: 0,
  ...hour,
  ...(week === undefined ? {} : { week: { sent: 0, failed: 0, integrations: [], ...week } }),
});

export const weekRow = (uid: string, lastFailed = false): WeekRow => ({
  uid,
  sent: 0,
  failed: 0,
  lastFailed,
});

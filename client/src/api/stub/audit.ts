/** The stub's audit log: a made-up month, in the shapes that the server gives (`docs/server/audit-log.md`). */
import type {
  AuditAction,
  AuditApi,
  AuditCheck,
  AuditChange,
  AuditEntry,
  AuditFilter,
  AuditFormat,
  AuditKept,
  AuditList,
  AuditWindow,
} from '../audit';
import { ApiError } from '../types';

type Person = AuditEntry['actor'];
/** One entry, by how long ago it was. */
export interface StubAuditEntry extends Partial<
  Pick<AuditEntry, 'token' | 'version' | 'facts' | 'values' | 'withheld' | 'address' | 'diff'>
> {
  readonly minutesAgo: number;
  readonly by: Person;
  readonly action: AuditAction;
  /** `kind:id`. */
  readonly on: string;
  readonly name?: string;
  readonly exists?: boolean;
}

const PAGE = 50;
const H = 60;
const D = 24 * H;
const CHANGE: Readonly<Record<string, AuditChange>> = {
  create: 'create',
  delete: 'delete',
  revoke: 'delete',
  restore: 'restore',
  undelete: 'restore',
  extend: 'alert',
  end: 'alert',
  ack: 'alert',
  resolve: 'alert',
  test: 'alert',
  open: 'access',
  close: 'access',
  export: 'access',
  refused: 'access',
  kek_rewrap: 'system',
};
const OWN_ID: readonly string[] = ['board', 'folder', 'contact_point', 'saved_query'];
const NOT_LOOKED_UP: readonly string[] = ['annotation', 'secret', 'data_key', 'alert_instance'];

function made(self: Person, now: number): readonly StubAuditEntry[] {
  const ben: Person = { kind: 'user', id: 'u-ben', name: 'Ben Falk' };
  const robot: Person = { kind: 'service_account', id: 's-terraform', name: 'terraform' };
  const server: Person = { kind: 'system', name: 'System' };
  const nobody: Person = { kind: 'nobody', name: 'Unknown' };
  const vic: Person = { kind: 'user', id: 'u-vic', name: 'Vic Marsh' };
  const plan = { token: { id: 't-prod', name: 'production' }, address: '192.0.2.17' };
  const span = (minutesAgo: number) => {
    const to = now - (minutesAgo + 1) * 60_000;
    return { from: to - 190_000, to };
  };
  const set = (path: string, from: unknown, value: unknown) => [
    { op: 'test', path, value: from },
    { op: 'replace', path, value },
  ];
  const board = { on: 'board:svc-overview', name: 'Service overview', exists: true };
  const rule = { on: 'alert_rule:r-1', name: 'Checkout error ratio', exists: true };
  return [
    {
      ...board,
      minutesAgo: 4,
      by: self,
      action: 'board.update',
      version: 12,
      address: '192.0.2.7',
      facts: {
        items: [
          {
            what: 'panel',
            did: 'changed',
            id: 'p-1',
            name: 'Error ratio',
            parts: ['query', 'thresholds'],
          },
          { what: 'panel', did: 'added', id: 'p-9', name: 'Queue depth' },
          { what: 'title', did: 'changed', from: 'Services', to: 'Service overview' },
        ],
        more: 0,
      },
    },
    {
      ...rule,
      minutesAgo: 21,
      by: ben,
      action: 'alert_rule.update',
      address: '198.51.100.24',
      diff: [
        ...set('/severity', 'SEV3', 'SEV2'),
        { op: 'replace', path: '/condition/value', value: 0.05 },
        { op: 'remove', path: '/annotations/runbook' },
      ],
    },
    {
      minutesAgo: 38,
      by: ben,
      action: 'silence.create',
      on: 'silence:s-1',
      exists: true,
      address: '198.51.100.24',
      values: { until: 0 },
      diff: {
        reason: 'Disk is being replaced',
        scope: { conditions: [{ label: 'service', op: 'is', values: ['checkout'] }] },
        covered: { rules: 2, alerts: 5 },
      },
    },
    {
      minutesAgo: 55,
      by: ben,
      action: 'alert.ack',
      on: 'alert_instance:r-1/9f31',
      diff: { state: 'firing' },
    },
    {
      minutesAgo: 70,
      by: ben,
      action: 'session.open',
      on: 'user:u-ben',
      name: 'Ben Falk',
      exists: true,
      address: '198.51.100.24',
    },
    {
      minutesAgo: 3 * H,
      by: robot,
      action: 'contact_point.update',
      on: 'contact_point:payments',
      name: 'Payments on call',
      exists: true,
      ...plan,
      diff: [
        { op: 'replace', path: '/integrations/0/settings/to/0', value: '[redacted-email]' },
        { op: 'add', path: '/integrations/1/sendResolved', value: true },
      ],
    },
    {
      minutesAgo: 3 * H + 1,
      by: robot,
      action: 'notification_policy.update',
      on: 'notification_policy:default',
      exists: true,
      ...plan,
      diff: [{ op: 'replace', path: '/routes/0/groupWait', value: '30s' }],
    },
    {
      minutesAgo: 5 * H,
      by: self,
      action: 'user.update',
      on: 'user:u-ben',
      name: 'Ben Falk',
      exists: true,
      values: { role: ['viewer', 'editor'] },
      diff: { role: ['viewer', 'editor'] },
    },
    {
      minutesAgo: 6 * H,
      by: nobody,
      action: 'sign_in.refused',
      on: 'user:u-ben',
      name: 'Ben Falk',
      exists: true,
      values: {
        count: 1412,
        ...span(6 * H),
        reasons: { failed: 9, throttled: 1403 },
        addresses: [
          { address: '203.0.113.9', atLeast: 1390 },
          { address: '2001:db8:7::/64', atLeast: 12 },
        ],
        moreAddresses: true,
      },
    },
    {
      minutesAgo: 6 * H + 1,
      by: vic,
      action: 'access.refused',
      on: 'organisation:o-1',
      exists: true,
      values: {
        count: 5,
        ...span(6 * H + 1),
        reasons: { 'board.write': 5 },
        addresses: [{ address: '192.0.2.44', atLeast: 5 }],
      },
    },
    {
      minutesAgo: 6 * H + 2,
      by: nobody,
      action: 'token.refused',
      on: 'token:',
      values: {
        count: 40,
        ...span(6 * H + 2),
        reasons: { 'token.invalid': 40 },
        addresses: [{ address: '203.0.113.9', atLeast: 40 }],
      },
    },
    { minutesAgo: D, by: self, action: 'board.update', on: 'board:b-priv', withheld: true },
    {
      minutesAgo: D + 30,
      by: ben,
      action: 'board.delete',
      on: 'board:old',
      name: 'Old capacity',
      exists: false,
    },
    {
      minutesAgo: D + 2 * H,
      by: ben,
      action: 'folder.rename',
      on: 'folder:team-a',
      name: 'Payments',
      exists: true,
      diff: set('/title', 'Team A', 'Payments'),
    },
    {
      minutesAgo: D + 3 * H,
      by: self,
      action: 'token.create',
      on: 'token:t-prod',
      name: 'production',
      exists: true,
      diff: { role: 'admin', expires_at: '2027-02-28T09:00:00Z' },
    },
    {
      minutesAgo: D + 4 * H,
      by: self,
      action: 'audit.export',
      on: 'organisation:o-1',
      exists: true,
      values: { format: 'csv', filter: { kind: ['user'] } },
      diff: { format: 'csv', filter: { kind: ['user'] } },
    },
    {
      minutesAgo: 2 * D,
      by: self,
      action: 'retention_policy.update',
      on: 'retention_policy:alert_history',
      exists: true,
      values: { from: 13, to: 25 },
      diff: { from: 13, to: 25 },
    },
    {
      minutesAgo: 2 * D + H,
      by: server,
      action: 'secret.kek_rewrap',
      on: 'data_key:k-2',
      diff: { from: 'k-1', to: 'k-2', data_keys: 3 },
    },
    {
      minutesAgo: 2 * D + 2 * H,
      by: ben,
      action: 'saved_query.create',
      on: 'saved_query:q-1',
      name: 'Slow checkouts',
      exists: true,
      diff: { area: 'shared' },
    },
    { minutesAgo: 3 * D, by: ben, action: 'silence.create', on: 'silence:s-0', withheld: true },
    {
      minutesAgo: 3 * D + H,
      by: ben,
      action: 'incident.resolve',
      on: 'incident:INC-7',
      name: 'Checkout is slow',
      exists: true,
      diff: { members: 4 },
    },
    {
      minutesAgo: 4 * D,
      by: self,
      action: 'board.undelete',
      on: 'board:old',
      name: 'Old capacity',
      exists: false,
    },
    ...Array.from({ length: 60 }, (_, i): StubAuditEntry => ({
      ...(i % 3 === 0 ? board : rule),
      minutesAgo: 5 * D + i * 7 * H,
      by: i % 2 === 0 ? robot : ben,
      ...(i % 2 === 0 ? plan : {}),
      action: i % 3 === 0 ? 'board.update' : i % 3 === 1 ? 'alert_rule.pause' : 'alert_rule.resume',
      diff: i % 3 === 0 ? [] : { paused: i % 3 === 1 },
    })),
  ];
}

export class StubAudit implements AuditApi {
  private entries: readonly AuditEntry[] = [];

  constructor(
    private readonly now: () => number,
    self: { readonly id: string; readonly name: string },
  ) {
    this.reset(made({ kind: 'user', id: self.id, name: self.name }, this.now()));
  }

  /** Newest first. */
  reset(all: readonly StubAuditEntry[]): void {
    const start = this.now();
    this.entries = all.map(({ minutesAgo, by, on, name, exists, diff, ...e }, i) => {
      const ms = start - minutesAgo * 60_000;
      const [kind = '', ...rest] = on.split(':');
      const id = rest.join(':');
      const isOwn = OWN_ID.includes(kind);
      const values =
        e.values !== undefined && 'until' in e.values ? { until: start + 7_200_000 } : e.values;
      return {
        withheld: false,
        ...e,
        ...(values === undefined ? {} : { values }),
        ...(diff === undefined ? {} : { diff }),
        id: String(ms * 1000 + i),
        at: new Date(ms).toISOString(),
        actor: by,
        change: CHANGE[e.action.split('.').at(-1) ?? ''] ?? 'change',
        resource: {
          kind,
          id,
          ...(isOwn ? { subject: `own-${id}` } : {}),
          ...(name === undefined ? {} : { name }),
          ...(NOT_LOOKED_UP.includes(kind) ? {} : { exists: exists === true }),
        },
        hasDiff: diff !== undefined,
        requestId: `01a2-${String(i)}`,
      };
    });
  }

  private chosen(f: AuditFilter, w: AuditWindow): readonly AuditEntry[] {
    const isOne = (want: string, has: string | undefined): boolean => want === '' || want === has;
    return this.entries.filter((e) => {
      const at = Date.parse(e.at);
      return (
        at >= w.fromMs &&
        (w.toMs === null || at < w.toMs) &&
        isOne(f.actor, e.actor.id) &&
        isOne(f.token, e.token?.id) &&
        isOne(f.change, e.change) &&
        isOne(f.kind, e.resource.kind) &&
        isOne(f.resource, `${e.resource.kind}:${e.resource.id}`) &&
        isOne(f.subject, e.resource.subject)
      );
    });
  }

  list(f: AuditFilter, w: AuditWindow, before?: string, signal?: AbortSignal): Promise<AuditList> {
    signal?.throwIfAborted();
    const all = this.chosen(f, w).filter(
      (e) => before === undefined || Number(e.id) < Number(before),
    );
    return Promise.resolve({
      items: all.slice(0, PAGE).map((e) => ({ ...e, diff: undefined })),
      more: all.length > PAGE,
    });
  }

  entry(id: string): Promise<AuditEntry> {
    const e = this.entries.find((x) => x.id === id);
    return e === undefined
      ? Promise.reject(new ApiError('notFound', 'no such entry'))
      : Promise.resolve(e);
  }

  private policy: AuditKept = {
    domain: 'audit',
    unit: 'month',
    class: 37,
    default: 13,
    classes: [13, 25, 37, 61, 84],
    floor: '',
    converging: false,
  };

  private floorOf(months: number): string {
    const d = new Date(this.now());
    return new Date(d.setUTCMonth(d.getUTCMonth() - months)).toISOString();
  }

  kept(): Promise<AuditKept> {
    return Promise.resolve({ ...this.policy, floor: this.floorOf(this.policy.class) });
  }

  keep(months: number, confirm?: string): Promise<AuditKept> {
    const was = this.policy.class;
    const floor = this.floorOf(months);
    if (months < was && confirm !== `${String(was)}@${String(months)}`) {
      const hint = {
        reason: 'retention.audit.confirm',
        confirm: `${String(was)}@${String(months)}`,
        floor,
        entries: 12_345,
        more: false,
        back_days: 7,
      };
      return Promise.reject(new ApiError('conflict', 'entries would go', { detail: { hint } }));
    }
    const { backUntil, ...rest } = this.policy;
    const until = new Date(this.now() + 7 * 86_400_000).toISOString();
    this.policy = {
      ...rest,
      class: months, // All is back with the time from before.
      ...(months < was
        ? { backUntil: until }
        : backUntil !== undefined && months < 37
          ? { backUntil }
          : {}),
    };
    return this.kept();
  }

  /** In parts of 30. `localStorage['pulsus-dash.stub.audit']`: `slow`, the second part never comes; `fault`, one is changed. */
  check(after?: string, signal?: AbortSignal): Promise<AuditCheck> {
    const how = globalThis.localStorage.getItem('pulsus-dash.stub.audit');
    const oldest = [...this.entries].reverse();
    const left = oldest.filter((e) => after === undefined || Number(e.id) > Number(after));
    const fault = how === 'fault' ? left.findIndex((e) => e.action === 'folder.rename') : -1;
    const part = left.slice(0, fault >= 0 ? Math.min(fault, 30) : 30);
    const [bad] = fault >= 0 && fault < 30 ? left.slice(fault) : [];
    if (after !== undefined && how === 'slow')
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    const [first] = part;
    const last = part.at(-1);
    return Promise.resolve({
      checked: part.length,
      ...(first === undefined ? {} : { from: first.at }),
      ...(last === undefined ? {} : { to: last.at }),
      ...(after === undefined ? { start: 'first' as const } : {}),
      hash: '5f0c9a37'.repeat(8),
      ...(bad === undefined
        ? left.length > 30 && last !== undefined
          ? { next: last.id }
          : {}
        : { broken: { why: 'changed' as const, id: bad.id, at: bad.at } }),
    });
  }

  export(f: AuditFilter, w: AuditWindow, format: AuditFormat): Promise<Blob> {
    const all = this.chosen(f, w);
    const n = String(all.length);
    const lines =
      format === 'csv'
        ? ['id,time,action', ...all.map((e) => `${e.id},${e.at},${e.action}`), `end,${n},`]
        : [...all.map((e) => JSON.stringify(e)), `{"end":true,"entries":${n}}`];
    return Promise.resolve(new Blob([`${lines.join('\n')}\n`], { type: 'text/plain' }));
  }
}

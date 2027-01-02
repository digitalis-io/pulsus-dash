/** The stub's audit log: a made-up month, in the shapes that the server gives (`docs/server/audit-log.md`). */
import type {
  AuditAction,
  AuditApi,
  AuditCheck,
  AuditChange,
  AuditCopy,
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
  /** Whose Personal area it is in. */
  readonly owner?: Person;
}

const PAGE = 50;
const H = 60;
const D = 24 * H;
const DAY = 86_400_000;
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
/** A made-up hash, of each entry its own. */
const hashOf = (e: AuditEntry): string =>
  (Number(e.id) % 2 ** 32).toString(16).padStart(8, '0').repeat(8);
const NOT_LOOKED_UP: readonly string[] = ['annotation', 'secret', 'data_key', 'alert_instance'];

function made(self: Person, now: number): readonly StubAuditEntry[] {
  const ben: Person = { kind: 'user', id: 'u-ben', name: 'Ben Falk' };
  const robot: Person = { kind: 'service_account', id: 's-terraform', name: 'terraform' };
  const server: Person = { kind: 'system', name: 'System' };
  const nobody: Person = { kind: 'nobody', name: 'Unknown' };
  const vic: Person = { kind: 'user', id: 'u-vic', name: 'Vic Marsh' };
  const plan = { token: { id: 't-prod', name: 'production' }, address: '192.0.2.17' };
  const span = (minutesAgo: number) => {
    // Within the minute before the entry, as the server sums them up.
    const to = now - minutesAgo * 60_000 - 5_000;
    return { from: to - 50_000, to };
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
    {
      minutesAgo: D - 5,
      by: ben,
      action: 'board.update',
      on: 'board:b-priv',
      version: 2,
      name: 'Salary costs',
      exists: true,
      owner: ben,
      facts: {
        items: [
          { what: 'panel', did: 'added', id: 'p-1', name: 'By team' },
          { what: 'title', did: 'changed', from: 'Costs', to: 'Salary costs' },
        ],
        more: 0,
      },
    },
    {
      minutesAgo: D,
      by: ben,
      action: 'board.create',
      on: 'board:b-priv',
      name: 'Salary costs',
      exists: true,
      owner: ben,
      diff: [
        { op: 'add', path: '', value: { title: 'Salary costs', panels: [], sections: [] } },
        { op: 'add', path: '/folder', value: 'personal' },
      ],
    },
    {
      minutesAgo: D + 10,
      by: ben,
      action: 'saved_query.update',
      on: 'saved_query:q-priv',
      name: 'Who signed in late',
      exists: true,
      owner: ben,
    },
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
    // Older than the shortest time that the log can be kept.
    ...[420, 450, 800].map((days) => ({
      minutesAgo: days * D,
      by: ben,
      action: 'folder.rename' as const,
      on: 'folder:f-old',
      name: 'Archive',
      exists: true,
      diff: [{ op: 'replace', path: '/title', value: 'Archive' }],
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
    this.entries = all.map(({ minutesAgo, by, on, name, exists, owner, diff, ...e }, i) => {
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
          ...(owner?.id === undefined ? {} : { owner: { id: owner.id, name: owner.name } }),
          ...(NOT_LOOKED_UP.includes(kind) ? {} : { exists: exists === true }),
        },
        hasDiff: diff !== undefined,
        requestId: `01a2-${String(i)}`,
      };
    });
  }

  private chosen(f: AuditFilter, w: AuditWindow): readonly AuditEntry[] {
    const isOne = (want: string, has: string | undefined): boolean => want === '' || want === has;
    return this.shown().filter((e) => {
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
    const e = this.shown().find((x) => x.id === id);
    return e === undefined
      ? Promise.reject(new ApiError('notFound', 'no such entry'))
      : Promise.resolve(e);
  }

  private months = 37;
  /** Until when what a shorter time hid can be brought back, and the time that showed all of it. */
  private back: { readonly until: number; readonly months: number } | null = null;

  private floorOf(months: number): number {
    const d = new Date(this.now());
    return d.setUTCMonth(d.getUTCMonth() - months);
  }

  kept(): Promise<AuditKept> {
    return Promise.resolve({
      domain: 'audit',
      unit: 'month',
      class: this.months,
      default: 13,
      classes: [13, 25, 37, 61, 84],
      floor: new Date(this.floorOf(this.months)).toISOString(),
      converging: false,
      ...(this.back === null ? {} : { backUntil: new Date(this.back.until).toISOString() }),
    });
  }

  keep(months: number, confirm?: string): Promise<AuditKept> {
    const was = this.months;
    const floor = this.floorOf(months);
    const asked = `${String(was)}@${String(Math.floor(floor / DAY))}`;
    // A confirmation is of one class, also when the time would be longer now.
    if (months > was && confirm !== undefined && !confirm.startsWith(`${String(was)}@`)) {
      const hint = { reason: 'retention.audit.changed', class: was };
      return Promise.reject(new ApiError('conflict', 'it has changed', { detail: { hint } }));
    }
    if (months < was && confirm !== asked) {
      const hint = {
        reason: 'retention.audit.confirm',
        confirm: asked,
        floor: new Date(floor).toISOString(),
        entries: this.shown().filter((e) => Date.parse(e.at) < floor).length,
        more: false,
        back_days: 7,
      };
      return Promise.reject(new ApiError('conflict', 'entries would go', { detail: { hint } }));
    }
    if (months < was)
      this.back = {
        until: this.now() + 7 * DAY,
        months: Math.max(was, this.back?.months ?? 0),
      };
    else if (months >= (this.back?.months ?? 0)) this.back = null;
    this.months = months;
    return this.kept();
  }

  private shown(): readonly AuditEntry[] {
    const floor = this.floorOf(this.months);
    return this.entries.filter((e) => Date.parse(e.at) >= floor);
  }

  /**
   * In parts of 30. `localStorage['pulsus-dash.stub.audit']`: `slow`, the second part never comes; `look`, some entries can't be told;
   * `changed` and `gap`, a fault at the newest renaming of a folder.
   */
  check(
    { after, expect }: { after?: string | undefined; expect?: string | undefined },
    signal?: AbortSignal,
  ): Promise<AuditCheck> {
    const how = globalThis.localStorage.getItem('pulsus-dash.stub.audit');
    const all = [...this.shown()].reverse();
    const left = all.filter((e) => after === undefined || Number(e.id) > Number(after));
    if (after !== undefined && how === 'slow')
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    const why = how === 'changed' || how === 'gap' ? how : undefined;
    const bad = why === undefined ? undefined : all.findLast((e) => e.action === 'folder.rename');
    const at = left.slice(0, 30).findIndex((e) => e === bad);
    const part = left.slice(0, at < 0 ? 30 : at);
    const [first, last, before] = [part[0], part.at(-1), part.at(-1)?.id ?? after];
    const some = (action: AuditAction) => {
      const ids = part.filter((e) => how === 'look' && e.action === action).map((e) => e.id);
      return ids.length === 0 ? undefined : { count: ids.length, ids: ids.slice(0, 20) };
    };
    const unclear = some('alert_rule.update');
    const late = some('silence.create');
    const expected = part.find((e) => hashOf(e) === expect);
    return Promise.resolve({
      checked: part.length,
      ...(first === undefined ? {} : { from: first.at }),
      ...(last === undefined ? {} : { to: last.at, hash: hashOf(last) }),
      ...(after === undefined
        ? {
            start: all.length === this.entries.length ? ('first' as const) : ('continues' as const),
          }
        : {}),
      ...(unclear === undefined ? {} : { unclear }),
      ...(late === undefined ? {} : { late }),
      ...(expected === undefined ? {} : { expected: expected.id }),
      ...(at < 0 && left.length > 30 && last !== undefined ? { next: last.id } : {}),
      ...(at < 0 || bad === undefined || why === undefined
        ? {}
        : {
            broken: {
              why,
              id: bad.id,
              at: bad.at,
              ...(before === undefined ? {} : { after: before }),
            },
          }),
    });
  }

  /** All of it is copied. `localStorage['pulsus-dash.stub.auditCopy']`: `off`; or a reason why the last four entries wait, and some were skipped. */
  copy(): Promise<AuditCopy> {
    const how = globalThis.localStorage.getItem('pulsus-dash.stub.auditCopy');
    const [newest, , , since, to] = this.entries;
    if (how === 'off' || newest === undefined) return Promise.resolve({ on: how !== 'off' });
    if (how === null || since === undefined || to === undefined)
      return Promise.resolve({ on: true, copiedTo: newest.at });
    return Promise.resolve({
      on: true,
      copiedTo: to.at,
      waiting: { count: 4, since: since.at },
      failingSince: since.at,
      reason: how as NonNullable<AuditCopy['reason']>,
      skipped: 12,
      ...(how === 'mask' ? { entry: since.id } : {}),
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

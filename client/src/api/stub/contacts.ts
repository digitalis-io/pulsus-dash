/**
 * The stub's contact points (#763), in memory, with the server's secret, version and role rules: a
 * value becomes a status, keep needs a stored secret, null clears, a stale ETag conflicts and each
 * role has one holder. Nothing is sent: a test of any enabled integration succeeds.
 */
import { kindOf } from '../../alerts/contacts/kinds';
import {
  ApiError,
  ContactConflictError,
  ContactUsedByError,
  type AlertingStatus,
  type ContactPoint,
  type ContactPointBody,
  type ContactPointPage,
  type ContactPointRole,
  type ContactPointSaveResult,
  type ContactPointTestResult,
  type ContactPointUsedBy,
  type FieldError,
} from '../types';

type Integration = ContactPoint['integrations'][number];
type Tree = Record<string, unknown>;

const ISO = '2026-11-18T09:30:00.000Z';

/** A default webhook, as an organisation that already has one. */
const SEED: readonly ContactPoint[] = [
  {
    uid: 'ops-webhook',
    name: 'Ops webhook',
    isDefault: true,
    isFallback: false,
    isHeartbeat: false,
    version: 1,
    etag: '1',
    createdAt: ISO,
    updatedAt: ISO,
    delivery: { retries: 5, timeoutSeconds: 10, sendResolved: true },
    templates: {},
    integrations: [
      {
        uid: 'hook',
        kind: 'webhook',
        disabled: false,
        settings: { url: { set: true, last4: 'a1b2', rotated_at: ISO }, method: 'POST' },
      },
    ],
    limitsState: 'active',
  },
];

const conflict = (reason: string): ApiError =>
  new ApiError('conflict', 'contact point conflict', { detail: { hint: { reason } } });

function isTree(v: unknown): v is Tree {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The stored element a written one resolves against: a header's by its name, else by position. */
function storedAt(was: unknown, node: Tree, i: number): unknown {
  if (!Array.isArray(was)) return undefined;
  const name = node['name'];
  if (typeof name !== 'string') return was[i] as unknown;
  return was.find(
    (x) => isTree(x) && String(x['name']).toLowerCase() === name.toLowerCase(),
  ) as unknown;
}

const FLAG = {
  default: 'isDefault',
  fallback: 'isFallback',
  heartbeat: 'isHeartbeat',
} as const;

type Health = NonNullable<ContactPoint['health']>;

/** A contact point's health unless a test gives it one: every message arrived. */
function healthOf(p: ContactPoint, now: number): Health {
  return (
    p.health ?? {
      windowSeconds: 3600,
      state: 'healthy',
      successRatio: 1,
      delivered: 12,
      failed: 0,
      unsent: 0,
      lastDeliveredAt: now - 120_000,
      lastFailedAt: null,
      week: {
        sent: 212,
        failed: 0,
        integrations: p.integrations.map(({ uid }) => ({
          uid,
          sent: 212,
          failed: 0,
          lastFailed: false,
        })),
      },
    }
  );
}

export class StubContacts {
  private readonly points = new Map<string, ContactPoint>();
  private readonly deleted = new Set<string>();
  private readonly used = new Map<string, Partial<ContactPointUsedBy>>();

  constructor(private readonly now: () => number) {
    this.reset(SEED);
  }

  /** Replaces the contact points and what uses them (tests). */
  reset(
    points: readonly ContactPoint[],
    used: Readonly<Record<string, Partial<ContactPointUsedBy>>> = {},
  ): void {
    this.points.clear();
    this.used.clear();
    for (const p of points) this.points.set(p.uid, structuredClone(p));
    for (const [uid, u] of Object.entries(used)) this.used.set(uid, u);
  }

  private find(uid: string): ContactPoint {
    const p = this.points.get(uid);
    if (p === undefined) throw new ApiError('notFound', 'contact point not found');
    return p;
  }

  list(): ContactPointPage {
    const items = [...this.points.values()]
      .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
      .map((p) => ({
        uid: p.uid,
        name: p.name,
        isDefault: p.isDefault,
        isFallback: p.isFallback,
        isHeartbeat: p.isHeartbeat,
        version: p.version,
        etag: p.etag,
        updatedAt: p.updatedAt,
        integrations: p.integrations.map(({ uid, kind, disabled }) => ({ uid, kind, disabled })),
        routeCount: this.usedBy(p.uid).routes.length,
        lastFailed: (p.health?.week?.integrations ?? [])
          .filter((i) => i.lastFailed)
          .map((i) => i.uid),
        ...(p.managedBy === undefined ? {} : { managedBy: p.managedBy }),
      }));
    return { items: items.slice(0, 1000), truncated: items.length > 1000 };
  }

  get(uid: string): ContactPoint {
    const p = this.find(uid);
    return structuredClone({ ...p, health: healthOf(p, this.now()) });
  }

  /** The written settings as they will be read: each secret form becomes its status or goes. */
  private resolve(node: unknown, was: unknown): unknown {
    if (Array.isArray(node)) {
      return node.map((x, i) => this.resolve(x, isTree(x) ? storedAt(was, x, i) : undefined));
    }
    if (!isTree(node)) return node;
    if (typeof node['value'] === 'string' && Object.keys(node).length === 1) {
      const v = node['value'];
      return {
        set: true,
        ...(v.length >= 16 ? { last4: v.slice(-4) } : {}),
        rotated_at: new Date(this.now()).toISOString(),
      };
    }
    if (node['keep'] === true || 'set' in node) {
      return isTree(was) && was['set'] === true ? was : { set: false };
    }
    return Object.fromEntries(
      Object.entries(node)
        .filter(([, x]) => x !== null)
        .map(([k, x]) => [k, this.resolve(x, isTree(was) ? was[k] : undefined)]),
    );
  }

  private write(body: ContactPointBody, stored: ContactPoint | null): ContactPoint {
    const fields: FieldError[] = [];
    if (body.name.length === 0) {
      fields.push({ pointer: '/name', messageKey: 'contact.name.invalid' });
    }
    const integrations = body.integrations.map((i, at) => {
      const old = stored?.integrations.find((x) => x.uid === i.uid && x.kind === i.kind);
      const was = old !== undefined && 'settings' in old ? old.settings : undefined;
      const settings = this.resolve(i.settings, was) as Tree;
      const k = kindOf(i.kind);
      for (const e of k?.check(k.read(settings)) ?? []) {
        const pointer = `/integrations/${String(at)}/settings${e.pointer}`;
        fields.push({ pointer, messageKey: e.key });
      }
      const uid = i.uid ?? `i${String(at)}`;
      return { uid, kind: i.kind, disabled: i.disabled, settings } as Integration;
    });
    if (fields.length > 0) throw new ApiError('invalid', 'invalid contact point', { fields });
    const uid = stored?.uid ?? body.uid ?? `cp-${String(this.points.size + 1)}`;
    const roles = {
      isDefault: body.isDefault,
      isFallback: body.isFallback ?? stored?.isFallback ?? false,
      isHeartbeat: body.isHeartbeat ?? stored?.isHeartbeat ?? false,
    };
    for (const p of this.points.values()) {
      if (p.uid === uid) continue;
      if (roles.isDefault && p.isDefault) throw conflict('default_taken');
      if (roles.isFallback && p.isFallback) throw conflict('fallback_taken');
      if (roles.isHeartbeat && p.isHeartbeat) throw conflict('heartbeat_taken');
    }
    const version = (stored?.version ?? 0) + 1;
    const at = new Date(this.now()).toISOString();
    return {
      ...stored,
      uid,
      name: body.name,
      ...roles,
      version,
      etag: String(version),
      createdAt: stored?.createdAt ?? at,
      updatedAt: at,
      delivery: body.delivery ?? { retries: 5, timeoutSeconds: 10, sendResolved: true },
      templates: body.templates ?? {},
      integrations,
      limitsState: 'active',
    };
  }

  create(body: ContactPointBody): ContactPoint {
    if (body.uid !== undefined && (this.points.has(body.uid) || this.deleted.has(body.uid))) {
      throw conflict('uid_taken');
    }
    const p = this.write(body, null);
    this.points.set(p.uid, p);
    return structuredClone(p);
  }

  private writable(uid: string, etag: string): ContactPoint {
    const p = this.find(uid);
    if (p.managedBy?.startsWith('provisioning:') === true) throw conflict('contact_point_managed');
    if (p.etag !== etag) throw new ContactConflictError(structuredClone(p));
    return p;
  }

  save(uid: string, etag: string, body: ContactPointBody): ContactPointSaveResult {
    const p = this.write(body, this.writable(uid, etag));
    this.points.set(uid, p);
    return { contactPoint: structuredClone(p), changed: true };
  }

  moveRole(uid: string, role: ContactPointRole, from: string): ContactPointSaveResult {
    const flag = FLAG[role];
    const [to, holder] = [this.find(uid), [...this.points.values()].find((p) => p[flag])];
    if (holder === to) return { contactPoint: structuredClone(to), changed: false };
    if ([to, holder].some((p) => p?.managedBy?.startsWith('provisioning:') === true)) {
      throw conflict('contact_point_managed');
    }
    if (holder?.uid !== from) {
      const who = holder === undefined ? null : { uid: holder.uid, name: holder.name };
      throw new ApiError('conflict', 'contact point conflict', {
        detail: { hint: { reason: 'holder_changed', holder: who } },
      });
    }
    const set = (p: ContactPoint, on: boolean): ContactPoint => {
      const version = p.version + 1;
      const next = { ...p, [flag]: on, version, etag: String(version) };
      this.points.set(p.uid, next);
      return next;
    };
    set(holder, false);
    return { contactPoint: structuredClone(set(to, true)), changed: true };
  }

  usedBy(uid: string): ContactPointUsedBy {
    const root = {
      routeId: 'root',
      name: '',
      path: ['root'],
      versions: ['0'],
      explicit: false,
      viaDefault: true,
    };
    return {
      contactPoint: uid,
      routes: this.find(uid).isDefault ? [root] : [],
      rules: [],
      scope: 'all',
      rulesTotal: 0,
      possibleRules: 0,
      groups: 0,
      complete: true,
      deletable: true,
      digest: `sha256:${'0'.repeat(64)}`,
      ...this.used.get(uid),
    };
  }

  remove(uid: string, etag: string, confirm?: string): void {
    this.writable(uid, etag);
    const u = this.usedBy(uid);
    if (u.routes.length > 0 && confirm !== u.digest) {
      const reason = confirm === undefined ? 'confirm_required' : 'used_by_changed';
      throw new ContactUsedByError(reason, u);
    }
    if (!u.deletable) throw conflict('contact_point_in_use');
    this.points.delete(uid);
    this.deleted.add(uid);
  }

  test(uid: string, integration: string): ContactPointTestResult {
    const i = this.find(uid).integrations.find((x) => x.uid === integration);
    if (i === undefined) throw new ApiError('notFound', 'contact point not found');
    if (i.disabled) throw conflict('integration_disabled');
    return {
      outcome: 'success',
      integration,
      kind: i.kind,
      job: '00000000-0000-4000-8000-000000000001',
      latencyMs: 182,
      status: i.kind === 'email' ? 250 : 200,
      contentKind: 'text',
      responseLength: 2,
    };
  }

  status(): AlertingStatus {
    const contactPoints = [...this.points.values()].map((p) => {
      const h = healthOf(p, this.now());
      return {
        uid: p.uid,
        name: p.name,
        isDefault: p.isDefault,
        health: h.state,
        successRatio: h.successRatio,
        pending: 0,
        delivered1h: h.delivered,
        failed1h: h.failed,
        unsent1h: h.unsent,
        lastDeliveredAt: h.lastDeliveredAt,
        lastFailedAt: h.lastFailedAt,
      };
    });
    return { contactPoints, contactPointsTruncated: false } as unknown as AlertingStatus;
  }
}

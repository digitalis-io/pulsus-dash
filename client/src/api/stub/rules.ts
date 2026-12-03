/**
 * The stub's alert rule store (#528 §3.1): rules kept in memory for the page's lifetime, behaving
 * as the rules API does (`docs/server/alert-rules-api.md`): specs checked by `checkRuleSpec` with
 * the server's keys, the tenant checked against the session's (`/tenant rule.tenant.unknown`),
 * uids `r-1`, `r-2`, …, etags, 409 with the current rule, unchanged saves (`changed: false`),
 * soft delete, the list's `q` and `link` filters, its facets and a cursor every 50 rules; links are
 * `unverified`. One default contact point, "Ops webhook".
 */
import type { AlertRuleSpec } from '../../alerts/spec';
import { checkRuleSpec } from '../../alerts/spec';
import { canonicalJson } from '../../boards/spec';
import {
  ApiError,
  RuleConflictError,
  type AlertRule,
  type AlertRuleSummary,
  type ContactPointPage,
  type RuleListRequest,
  type RulePage,
} from '../types';

const PAGE = 50;

/** The stub's contact points: one default. */
export const STUB_CONTACT_POINTS: ContactPointPage = {
  items: [
    {
      uid: 'ops-webhook',
      name: 'Ops webhook',
      isDefault: true,
      version: 1,
      updatedAt: '2026-11-18T09:30:00.000Z',
      integrations: [],
    },
  ],
  truncated: false,
};

interface Stored {
  readonly uid: string;
  readonly version: number;
  readonly updatedAt: number;
  readonly spec: AlertRuleSpec;
}

/** ASCII lower case, as the server's ILIKE. */
const lower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

export class StubRules {
  private readonly rules = new Map<string, Stored>();
  private next = 1;
  private last = 0;

  constructor(
    private readonly now: () => number,
    private readonly author: () => string,
    private readonly tenants: () => readonly string[],
    private readonly boardTitle: (uid: string) => string | undefined,
  ) {}

  /** A strictly increasing time, so the newest-first order is the write order. */
  private tick(): number {
    this.last = Math.max(this.now(), this.last + 1);
    return this.last;
  }

  private check(spec: AlertRuleSpec): void {
    const fields = checkRuleSpec(spec);
    if (fields.length > 0) throw new ApiError('invalid', 'invalid alert rule', { fields });
    if (spec.tenant !== undefined && !this.tenants().includes(spec.tenant)) {
      throw new ApiError('invalid', 'invalid alert rule', {
        fields: [{ pointer: '/tenant', messageKey: 'rule.tenant.unknown' }],
      });
    }
  }

  private summary(r: Stored): AlertRuleSummary {
    return {
      uid: r.uid,
      title: r.spec.title,
      kind: r.spec.kind,
      severity: r.spec.severity,
      version: r.version,
      updatedAt: new Date(r.updatedAt).toISOString(),
      updatedBy: { kind: 'local', name: this.author() },
      links: { count: (r.spec.links ?? []).length },
    };
  }

  private rule(r: Stored): AlertRule {
    return {
      ...this.summary(r),
      etag: String(r.version),
      schemaVersion: 1,
      spec: structuredClone(r.spec),
      linkStatus: (r.spec.links ?? []).map((l) => {
        const title = this.boardTitle(l.board);
        return {
          board: l.board,
          panel: l.panel,
          state: 'unverified' as const,
          ...(title === undefined ? {} : { boardTitle: title }),
        };
      }),
    };
  }

  private head(uid: string): Stored {
    const r = this.rules.get(uid);
    if (r === undefined) throw new ApiError('notFound', 'alert rule not found');
    return r;
  }

  get(uid: string): AlertRule {
    return this.rule(this.head(uid));
  }

  create(spec: AlertRuleSpec): AlertRule {
    this.check(spec);
    const uid = `r-${String(this.next++)}`;
    const r: Stored = { uid, version: 1, updatedAt: this.tick(), spec: structuredClone(spec) };
    this.rules.set(uid, r);
    return this.rule(r);
  }

  save(uid: string, etag: string, spec: AlertRuleSpec): { rule: AlertRule; changed: boolean } {
    const head = this.head(uid);
    this.check(spec);
    if (etag !== String(head.version)) {
      throw new RuleConflictError(this.rule(head), structuredClone(spec));
    }
    if (canonicalJson(head.spec) === canonicalJson(spec)) {
      return { rule: this.rule(head), changed: false };
    }
    const r: Stored = {
      uid,
      version: head.version + 1,
      updatedAt: this.tick(),
      spec: structuredClone(spec),
    };
    this.rules.set(uid, r);
    return { rule: this.rule(r), changed: true };
  }

  remove(uid: string, etag: string): void {
    const head = this.head(uid);
    if (etag !== String(head.version)) throw new RuleConflictError(this.rule(head), null);
    this.rules.delete(uid);
  }

  private matches(r: Stored, q: string | undefined): boolean {
    if (q === undefined || q === '') return true;
    const needle = lower(q);
    const s = r.spec;
    const hay = [
      s.title,
      ...s.queries.map((x) => x.text),
      ...Object.entries(s.labels ?? {}).flat(),
    ];
    return hay.some((h) => lower(h).includes(needle));
  }

  list(req: RuleListRequest): RulePage {
    const all = [...this.rules.values()]
      .filter((r) => this.matches(r, req.q))
      .sort((a, b) => b.updatedAt - a.updatedAt || (a.uid < b.uid ? -1 : 1));
    const linked = (r: Stored) => (r.spec.links ?? []).length > 0;
    const facets = {
      linked: all.filter(linked).length,
      standalone: all.filter((r) => !linked(r)).length,
    };
    const shown =
      req.link === undefined ? all : all.filter((r) => linked(r) === (req.link === 'linked'));
    const from = req.cursor === undefined ? 0 : Number(/^o(\d+)$/.exec(req.cursor)?.[1] ?? NaN);
    if (!Number.isSafeInteger(from)) {
      throw new ApiError('invalid', 'invalid request', {
        fields: [{ pointer: '/cursor', messageKey: 'rules.cursor.invalid' }],
      });
    }
    const page = shown.slice(from, from + PAGE);
    return {
      items: page.map((r) => this.summary(r)),
      nextCursor: from + PAGE < shown.length ? `o${String(from + PAGE)}` : null,
      facets,
    };
  }
}

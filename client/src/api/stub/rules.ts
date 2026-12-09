/**
 * The stub's alert rule store (#528 §3.1): rules kept in memory for the page's lifetime, behaving
 * as the rules API does (`docs/server/alert-rules-api.md`): specs checked by `checkRuleSpec` with
 * the server's keys, the tenant checked against the session's (`/tenant rule.tenant.unknown`),
 * uids `r-1`, `r-2`, …, etags, 409 with the current rule, unchanged saves (`changed: false`),
 * soft delete, the list's `q`, `link` and `state` filters, its facets and a cursor every 50 rules;
 * links are `unverified`. A rule's state is `normal` (never evaluated) until a test or the demo sets
 * it (#576 §4.6). One default contact point, "Ops webhook".
 */
import type { AlertRuleSpec } from '../../alerts/spec';
import { checkRuleSpec } from '../../alerts/spec';
import { detachFromPanel } from '../../alerts/linkIntent';
import { canonicalJson } from '../../boards/spec';
import type { StubLinkedRule } from './overlays';
import type { Completeness } from '../../data/decode';
import type { SeriesFrame } from '../../data/frames';
import {
  ApiError,
  RuleConflictError,
  type AlertRule,
  type CreatedAlertRule,
  type DetachOutcome,
  type AlertRuleListItem,
  type AlertRuleSummary,
  type ContactPointPage,
  type PreviewDraft,
  type RuleListRequest,
  type RulePage,
  type RulePreview,
  type RuleState,
} from '../types';

/** A stub rule's evaluated state (#576 §4.6): what the evaluator would have left. */
export interface StubRuleState {
  readonly state: RuleState;
  readonly counts?: Partial<Record<Exclude<RuleState, 'normal'>, number>>;
  readonly lastEvalAt?: number;
  readonly lastEvalStatus?: 'ok' | 'error' | 'noData';
}

const NO_COUNTS = { pending: 0, firing: 0, resolved: 0, nodata: 0, error: 0, paused: 0 };

const PAGE = 50;

/** The stub's contact points: one default, no fallback (#577). */
const STUB_CONTACT_POINTS: ContactPointPage = {
  items: [
    {
      uid: 'ops-webhook',
      name: 'Ops webhook',
      isDefault: true,
      isFallback: false,
      isHeartbeat: false,
      version: 1,
      updatedAt: '2026-11-18T09:30:00.000Z',
      integrations: [],
    },
  ],
  truncated: false,
};

/** A duration of the interval pattern in ms (`1m` → 60 000); NaN otherwise. */
function durationMs(d: string): number {
  const m = /^([1-9][0-9]{0,4})([smh])$/.exec(d);
  if (m === null) return NaN;
  return Number(m[1]) * (m[2] === 's' ? 1_000 : m[2] === 'm' ? 60_000 : 3_600_000);
}

function previewInvalid(pointer: string, messageKey: string): ApiError {
  return new ApiError('invalid', 'invalid alert rule', { fields: [{ pointer, messageKey }] });
}

/** The stub's answer to a rule preview (see `StubApi.previewAlertRule`). */
function stubPreview(
  body: {
    readonly draft: PreviewDraft;
    readonly from: number;
    readonly to: number;
  },
  seriesOf: (timestamps: Float64Array, query: string) => SeriesFrame[],
  complete: Completeness,
): RulePreview {
  const d = body.draft;
  const ref = d.condition.ref;
  const condition =
    d.kind === 'absence'
      ? { type: 'noData', ref, over: '1m' }
      : { type: 'threshold', ref, op: 'above', value: 0 };
  const fields = checkRuleSpec({
    ...d,
    title: 'preview',
    ownerTeam: 'preview',
    severity: 'SEV4',
    for: '0',
    condition,
  });
  if (fields.length > 0) {
    throw new ApiError('invalid', 'invalid alert rule', {
      fields: fields.map((f) => ({ pointer: `/draft${f.pointer}`, messageKey: f.messageKey })),
    });
  }
  const { from, to } = body;
  if (from < 0) throw previewInvalid('/from', 'field.range');
  if (from >= to) throw previewInvalid('/to', 'field.range');
  const i = d.queries.findIndex((q) => q.ref === ref);
  const q = d.queries[i];
  if (q === undefined) throw previewInvalid('/draft/condition/ref', 'rule.condition.ref.unknown');
  const stepMs = q.planStepMs ?? durationMs(d.interval);
  if (stepMs > 604_800_000) {
    throw previewInvalid(
      q.planStepMs === undefined ? '/draft/interval' : `/draft/queries/${String(i)}/planStepMs`,
      'rule.preview.stepTooLarge',
    );
  }
  const startMs = Math.floor(from / stepMs) * stepMs;
  const endMs = Math.ceil(to / stepMs) * stepMs;
  if ((endMs - startMs) / stepMs > 11_000) throw previewInvalid('/from', 'range.too_long');
  const language =
    d.queries.find((x) => x.lang !== 'expression')?.lang === 'logql' ? 'logql' : 'promql';
  const text =
    q.lang === 'expression'
      ? q.text.replace(/\b[A-D]\b/g, (r) => `(${d.queries.find((x) => x.ref === r)?.text ?? r}\n)`)
      : q.text;
  const n = (endMs - startMs) / stepMs + 1;
  const timestamps = Float64Array.from({ length: n }, (_, k) => startMs + k * stepMs);
  const bytes = new TextEncoder().encode(text).length;
  const common = { query: text, expanded: text, stepMs, bytes };
  return {
    startMs,
    endMs,
    stepMs,
    series: seriesOf(timestamps, text),
    completeness: complete,
    window: { from, to },
    planned:
      language === 'promql' ? { language, ...common, rateApplied: false } : { language, ...common },
  };
}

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
  private readonly states = new Map<string, StubRuleState>();
  /** Idempotency-Keys of creates (#629): the canonical spec each was sent with and its rule. */
  private readonly keys = new Map<string, { readonly canon: string; readonly answer: AlertRule }>();
  /** The batches' keys (#527): their specs and their answers, in request order. */
  private readonly batchKeys = new Map<
    string,
    { readonly canon: string; readonly answer: readonly AlertRule[] }
  >();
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
      // The stub has no pause route; every rule runs (#632).
      paused: false,
    };
  }

  private listItem(r: Stored): AlertRuleListItem {
    const st = this.states.get(r.uid);
    return {
      ...this.summary(r),
      state: st?.state ?? 'normal',
      counts: { ...NO_COUNTS, ...st?.counts },
      ...(st?.lastEvalAt === undefined ? {} : { lastEvalAt: st.lastEvalAt }),
      ...(st?.lastEvalStatus === undefined ? {} : { lastEvalStatus: st.lastEvalStatus }),
    };
  }

  /** Sets a rule's evaluated state (tests and the demo). */
  setState(uid: string, s: StubRuleState): void {
    this.head(uid);
    this.states.set(uid, s);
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

  /** Every live rule with its evaluated state (the board overlay read, `stub/overlays.ts`). */
  linked(): StubLinkedRule[] {
    return [...this.rules.values()].map((r) => ({
      uid: r.uid,
      spec: r.spec,
      state: this.states.get(r.uid),
    }));
  }

  get(uid: string): AlertRule {
    return this.rule(this.head(uid));
  }

  /**
   * As the server (#629): a key sent again with the same canonical spec answers the first
   * create's answer as it was (`replayed`, whatever the rule became since); with another spec
   * `conflict` (`idempotency_key_reused`). The stub's keys never expire.
   */
  create(spec: AlertRuleSpec, idempotencyKey?: string): CreatedAlertRule {
    this.check(spec);
    const canon = canonicalJson(spec);
    if (idempotencyKey !== undefined && this.batchKeys.has(idempotencyKey)) {
      throw new ApiError('conflict', 'Idempotency-Key was used with another request', {
        detail: { hint: { reason: 'idempotency_key_reused' } },
      });
    }
    if (idempotencyKey !== undefined) {
      const held = this.keys.get(idempotencyKey);
      if (held !== undefined) {
        if (held.canon !== canon) {
          throw new ApiError('conflict', 'Idempotency-Key was used with another request', {
            detail: { hint: { reason: 'idempotency_key_reused' } },
          });
        }
        return { ...structuredClone(held.answer), replayed: true };
      }
    }
    const uid = `r-${String(this.next++)}`;
    const r: Stored = { uid, version: 1, updatedAt: this.tick(), spec: structuredClone(spec) };
    this.rules.set(uid, r);
    const answer = this.rule(r);
    if (idempotencyKey !== undefined) {
      this.keys.set(idempotencyKey, { canon, answer: structuredClone(answer) });
    }
    return answer;
  }

  /**
   * As the server's `rules/batch` (#527 §3.1): 1 to 8 specs created all or none, each refusal at
   * its `/rules/<i>/spec` pointer; the key replays the same specs' answer, and is refused (422) with
   * other specs or when a single create holds it (and the other way round, in `create`).
   */
  createBatch(specs: readonly AlertRuleSpec[], idempotencyKey: string): CreatedAlertRule[] {
    if (specs.length < 1 || specs.length > 8) {
      throw new ApiError('invalid', 'invalid request', {
        fields: [{ pointer: '/rules', messageKey: 'rule.batch.count' }],
      });
    }
    const fields = specs.flatMap((spec, i) => {
      try {
        this.check(spec);
        return [];
      } catch (e) {
        if (!(e instanceof ApiError) || e.kind !== 'invalid') throw e;
        return e.fields.map((f) => ({ ...f, pointer: `/rules/${String(i)}/spec${f.pointer}` }));
      }
    });
    if (fields.length > 0) throw new ApiError('invalid', 'invalid alert rule', { fields });
    const canon = JSON.stringify(specs.map((s) => canonicalJson(s)));
    const held = this.batchKeys.get(idempotencyKey);
    if (this.keys.has(idempotencyKey) || (held !== undefined && held.canon !== canon)) {
      throw new ApiError('conflict', 'Idempotency-Key was used with another request', {
        detail: { hint: { reason: 'idempotency_key_reused' } },
      });
    }
    if (held !== undefined) {
      return held.answer.map((a) => ({ ...structuredClone(a), replayed: true as const }));
    }
    const answer = specs.map((spec) => this.create(spec));
    this.batchKeys.set(idempotencyKey, { canon, answer: structuredClone(answer) });
    return answer;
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

  /**
   * As the server's detach (#530 §4): the stub's caller reads every rule, so it needs If-Match (a
   * null `etag` is 428 `invalid`, a stale one `RuleConflictError`); a link not on the head is
   * `notFound`; the head without the link is the next version.
   */
  detach(uid: string, etag: string | null, board: string, panel: string): DetachOutcome {
    const head = this.head(uid);
    if (etag === null) throw new ApiError('invalid', 'If-Match is required');
    if (etag !== String(head.version)) throw new RuleConflictError(this.rule(head), null);
    const spec = detachFromPanel(head.spec, board, panel);
    if ((spec.links ?? []).length === (head.spec.links ?? []).length) {
      throw new ApiError('notFound', 'alert rule link not found');
    }
    const r: Stored = { uid, version: head.version + 1, updatedAt: this.tick(), spec };
    this.rules.set(uid, r);
    const rule = this.rule(r);
    return { kind: 'saved', rule, changed: true, etag: rule.etag };
  }

  remove(uid: string, etag: string): void {
    const head = this.head(uid);
    if (etag !== String(head.version)) throw new RuleConflictError(this.rule(head), null);
    this.rules.delete(uid);
    this.states.delete(uid);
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
    const wanted = req.state ?? [];
    const shown = all
      .filter((r) => req.link === undefined || linked(r) === (req.link === 'linked'))
      .filter(
        (r) => wanted.length === 0 || wanted.includes(this.states.get(r.uid)?.state ?? 'normal'),
      );
    const from = req.cursor === undefined ? 0 : Number(/^o(\d+)$/.exec(req.cursor)?.[1] ?? NaN);
    if (!Number.isSafeInteger(from)) {
      throw new ApiError('invalid', 'invalid request', {
        fields: [{ pointer: '/cursor', messageKey: 'rules.cursor.invalid' }],
      });
    }
    const page = shown.slice(from, from + PAGE);
    return {
      items: page.map((r) => this.listItem(r)),
      nextCursor: from + PAGE < shown.length ? `o${String(from + PAGE)}` : null,
      facets,
    };
  }

  contactPoints(): ContactPointPage {
    return structuredClone(STUB_CONTACT_POINTS);
  }

  preview(
    body: { readonly draft: PreviewDraft; readonly from: number; readonly to: number },
    seriesOf: (timestamps: Float64Array, query: string) => SeriesFrame[],
    complete: Completeness,
  ): RulePreview {
    return stubPreview(body, seriesOf, complete);
  }
}

/**
 * The stub's alert rule store (#528 §3.1): rules kept in memory for the page's lifetime, behaving
 * as the rules API does (`docs/server/alert-rules-api.md`): specs checked by `checkRuleSpec` with
 * the server's keys, the tenant checked against the session's (`/tenant rule.tenant.unknown`),
 * uids `r-1`, `r-2`, …, etags, 409 with the current rule, unchanged saves (`changed: false`),
 * soft delete, the export (#672: the list's rules as canonical YAML), the list's `q`, `link`,
 * `board`, `team`, `folder`, `kind`, `severity` and `state`
 * filters (#529; every rule is in the root folder, and a board filter needs a board of the seed),
 * its facets over every filter but `link` and `state`, a cursor every 50 rules, and the filter
 * options (`options`, keyset pages by label then value). Each link's state is evaluated against
 * its board's head on every answer (`evaluateLink`, the server's twin, #674 §3.5): the rule's
 * `linkStatus`, the list's `unlinked` and `drifted` facets, filters and counts, the overlay's
 * link. Drift and the conditional re-sync answer as their routes do (no variable or scope checks).
 * A rule's state is `normal` (never evaluated) until a test or the demo sets it (#576 §4.6). One
 * default contact point, "Ops webhook".
 */
import type { AlertRuleSpec } from '../../alerts/spec';
import { checkRuleSpec } from '../../alerts/spec';
import { detachFromPanel } from '../../alerts/linkIntent';
import { closure, queryHash, type HashQuery } from '../../alerts/links/hash';
import {
  broughtRefs,
  readFaster,
  resyncedSpec,
  ruleInterval,
  resyncRefusals,
} from '../../alerts/links/resync';
import {
  evaluateLink,
  panelQueriesOf,
  type BoardHead,
  type LinkEval,
} from '../../alerts/links/state';
import { ruleYamlDocument } from '../../alerts/ruleYaml';
import { allPanels } from '../../boards/editorState';
import { intervalText } from '../../boards/minStep';
import { panelQueries } from '../../boards/panelQueries';
import { allValueOf } from '../../boards/resolveVariables';
import { isDataPanel } from '../../widgets/spec';
import { canonicalJson } from '../../boards/spec';
import type { StubLinkedRule } from './overlays';
import type { Completeness } from '../../data/decode';
import type { SeriesFrame } from '../../data/frames';
import {
  ApiError,
  ExportTooBroadError,
  RuleConflictError,
  type AlertRule,
  type AlertRulePin,
  type BoardSpec,
  type CreatedAlertRule,
  type DataPanelSpec,
  type DetachOutcome,
  type LinkDrift,
  type ResyncExpect,
  type AlertRuleListItem,
  type AlertRuleSummary,
  type PreviewDraft,
  type RuleFilterOption,
  type RuleImportItem,
  type RuleImportReport,
  type RuleFilterOptionPage,
  type RuleListRequest,
  type RuleOptionField,
  type RulePage,
  type RulePreview,
  type RuleState,
} from '../types';

/** A stub rule's evaluated state (#576 §4.6): what the evaluator would have left. */
export interface StubRuleState {
  readonly state: RuleState;
  readonly counts?: Partial<Record<Exclude<RuleState, 'normal' | 'nolines'>, number>>;
  readonly lastEvalAt?: number;
  readonly lastEvalStatus?: 'ok' | 'error' | 'noData' | 'noLines';
  readonly dataStopped?: NonNullable<AlertRuleListItem['dataStopped']>;
  readonly openOutside?: NonNullable<AlertRuleListItem['openOutside']>;
}

const NO_COUNTS = { pending: 0, firing: 0, resolved: 0, nodata: 0, error: 0, paused: 0 };

const PAGE = 50;

/** The most rules one export answers (#672, the server's `MaxExportDocs`). */
const EXPORT_MAX = 500;

/** The page of `options` (the server's largest). */
const OPTIONS_PAGE = 50;

/** The stub's one folder: every rule is in it. */
const ROOT_FOLDER = { uid: 'root', title: 'Root' } as const;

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
  // How often data arrives (`alerts/shortWindows.ts`): here every 15 s, and every 30 s for the metrics of processes.
  const counted = /^quantile\(0\.5, count_over_time\((.*)\[10m\]\) and \(.*\)\)$/.exec(text)?.[1];
  const common = { query: text, expanded: text, stepMs, bytes };
  return {
    startMs,
    endMs,
    stepMs,
    series:
      counted === undefined
        ? seriesOf(timestamps, text)
        : [
            {
              key: '0000000000000000',
              labels: {},
              timestamps,
              values: timestamps.map(() => (counted.startsWith('process_') ? 20 : 40)),
            },
          ],
    completeness: complete,
    window: { from, to },
    planned:
      language === 'promql' ? { language, ...common, rateApplied: false } : { language, ...common },
  };
}

type RuleLinkOf = NonNullable<AlertRuleSpec['links']>[number];

const conflict = (reason: 'unlinked' | 'panelChanged', message: string): ApiError =>
  new ApiError('conflict', message, { detail: { hint: { reason } } });

interface Stored {
  readonly uid: string;
  readonly version: number;
  /** The ETag: moves with every version and every pause or resume (#616, #627). */
  readonly etag: number;
  readonly paused: boolean;
  readonly updatedAt: number;
  readonly spec: AlertRuleSpec;
}

/** ASCII lower case, as the server's ILIKE. */
const lower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** An options cursor `options` wrote (`[label, value]` as JSON); else the server's 400. */
function optionCursor(cursor: string): readonly [string, string] {
  let v: unknown = null;
  try {
    v = JSON.parse(cursor);
  } catch {
    v = null;
  }
  if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string') {
    return [v[0], v[1]];
  }
  throw new ApiError('invalid', 'invalid request', {
    fields: [{ pointer: '/cursor', messageKey: 'rules.options.cursor.invalid' }],
  });
}

/** The pin route's limits (#579): links of a rule, panels of a board, a new panel's size. */
const PIN_LINKS_MAX = 8;
const BOARD_PANELS_MAX = 200;
const NEW_PANEL_W = 12;
const NEW_PANEL_H = 8;

/** A pin refused at `pointer` with `rule.pin.<key>` (400 invalid pin). */
const pinRefused = (pointer: string, key: string): ApiError =>
  new ApiError('invalid', 'invalid pin', { fields: [{ pointer, messageKey: `rule.pin.${key}` }] });

type PanelLang = 'promql' | 'logql' | 'expression';
type QueryRef = 'A' | 'B' | 'C' | 'D';
const isPanelLang = (l: string): l is PanelLang =>
  l === 'promql' || l === 'logql' || l === 'expression';

/** "al-" and 8 characters of [a-z0-9], as the server's new panel id. */
function newPanelId(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const buf = crypto.getRandomValues(new Uint8Array(8));
  return `al-${Array.from(buf, (b) => chars[b % chars.length] ?? 'a').join('')}`;
}

/**
 * The link of a pin to the existing panel `id` of a board (#579 §3.6, in order): the panel exists,
 * has a data query, its first data language is the rule's, and its closure has every ref; the
 * source is the board head and the panel's hash.
 */
function existingPanelLink(
  board: string,
  bs: BoardSpec,
  version: number,
  id: string,
  refs: readonly string[],
  spec: AlertRuleSpec,
): RuleLinkOf {
  const found = allPanels(bs).find((x) => x.panel.id === id);
  if (found === undefined) throw pinRefused('/panel', 'panel.unknown');
  const pq = isDataPanel(found.panel)
    ? panelQueries(found.panel).map((q) => ({ ref: q.ref, lang: q.lang, text: q.text }))
    : [];
  const lang = pq.find((q) => q.lang !== 'expression')?.lang;
  if (lang !== 'promql' && lang !== 'logql') throw pinRefused('/panel', 'panel.notData');
  if (lang !== spec.queries.find((q) => q.lang !== 'expression')?.lang) {
    throw pinRefused('/panel', 'lang.mismatch');
  }
  refs.forEach((r, j) => {
    try {
      closure(pq, [r]);
    } catch {
      throw pinRefused(`/refs/${String(j)}`, 'panel.refMissing');
    }
  });
  return {
    board,
    panel: id,
    refs: [...refs],
    origin: false,
    source: { boardVersion: version, queryHash: queryHash(pq, refs) },
  };
}

export class StubRules {
  private readonly rules = new Map<string, Stored>();
  private readonly states = new Map<string, StubRuleState>();
  /** What manages a rule from its source. */
  private readonly managed = new Map<string, string>();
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
    /** A board's head: live (with its spec), deleted (its last version) or missing. */
    private readonly boardHead: (uid: string) => BoardHead,
    /** The title of the folder a board is in (#877). */
    private readonly folderTitle: (board: string) => string = () => ROOT_FOLDER.title,
  ) {}

  /** A live board's title. */
  private boardTitle(uid: string): string | undefined {
    const h = this.boardHead(uid);
    return h.status === 'live' ? h.spec.title : undefined;
  }

  /** Each link of `spec` evaluated against its board's head (#674 §3.5). */
  private evals(spec: AlertRuleSpec): { readonly link: RuleLinkOf; readonly ev: LinkEval }[] {
    return (spec.links ?? []).map((link) => ({
      link,
      ev: evaluateLink(this.boardHead(link.board), link, spec.queries),
    }));
  }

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

  private summary(r: Stored): AlertRuleSummary & { readonly managedBy?: string } {
    const managedBy = this.managed.get(r.uid);
    return {
      uid: r.uid,
      title: r.spec.title,
      kind: r.spec.kind,
      severity: r.spec.severity,
      version: r.version,
      updatedAt: new Date(r.updatedAt).toISOString(),
      updatedBy: { kind: 'local', name: this.author() },
      links: { count: (r.spec.links ?? []).length },
      paused: r.paused,
      ...(managedBy === undefined ? {} : { managedBy }),
    };
  }

  private listItem(r: Stored): AlertRuleListItem {
    const st = this.states.get(r.uid);
    const links = r.spec.links ?? [];
    const evs = this.evals(r.spec);
    const reason = evs.find((x) => x.ev.state === 'unlinked')?.ev.reason;
    return {
      ...this.summary(r),
      etag: String(r.etag),
      ownerTeam: r.spec.ownerTeam,
      links: {
        count: links.length,
        boards: new Set(links.map((l) => l.board)).size,
        drifted: evs.filter((x) => x.ev.state === 'drifted').length,
        unlinked: evs.filter((x) => x.ev.state === 'unlinked').length,
        ...(reason === undefined ? {} : { reason }),
      },
      // A paused rule's state is paused, whatever it was (as the list query reads it).
      state: r.paused ? 'paused' : (st?.state ?? 'normal'),
      counts: { ...NO_COUNTS, ...st?.counts },
      ...(st?.lastEvalAt === undefined ? {} : { lastEvalAt: st.lastEvalAt }),
      ...(st?.lastEvalStatus === undefined ? {} : { lastEvalStatus: st.lastEvalStatus }),
      ...(st?.dataStopped === undefined ? {} : { dataStopped: st.dataStopped }),
      ...(st?.openOutside === undefined ? {} : { openOutside: st.openOutside }),
    };
  }

  /** Sets a rule's evaluated state (tests and the demo). */
  setState(uid: string, s: StubRuleState): void {
    this.head(uid);
    this.states.set(uid, s);
  }

  private rule(r: Stored): AlertRule {
    const lastEvalAt = this.states.get(r.uid)?.lastEvalAt;
    return {
      ...this.summary(r),
      etag: String(r.etag),
      // 2 with a data interval, as the server stores it (`rulespec.SchemaVersionOf`, #888).
      schemaVersion: r.spec.queries.some((q) => q.scrapeMs !== undefined) ? 2 : 1,
      spec: structuredClone(r.spec),
      folder: ROOT_FOLDER.uid,
      ...(lastEvalAt === undefined ? {} : { lastEvalAt }),
      linkStatus: this.evals(r.spec).map(({ link: l, ev }) => {
        const title = this.boardTitle(l.board);
        return {
          board: l.board,
          panel: l.panel,
          state: ev.state,
          ...(ev.drift === undefined ? {} : { drift: ev.drift }),
          ...(ev.reason === undefined ? {} : { reason: ev.reason }),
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

  /**
   * Every live rule with its evaluated state and its links' states on `board` (the board overlay
   * read, `stub/overlays.ts`).
   */
  linked(board: string): StubLinkedRule[] {
    return [...this.rules.values()].map((r) => ({
      uid: r.uid,
      spec: r.spec,
      state: this.states.get(r.uid),
      links: this.evals(r.spec)
        .filter((x) => x.link.board === board)
        .map((x) => ({ panel: x.link.panel, refs: x.link.refs, ev: x.ev })),
    }));
  }

  /**
   * As the Explore overlay read (#647 §4.3): every live rule of `tenant` (a rule without one: the
   * first tenant by slug) one of whose refs hashes (T16-032) as one of `hashes`, each with one
   * synthetic `explore` link naming the matched refs in order. Only hashes are compared.
   */
  explore(hashes: readonly string[], tenant: string): StubLinkedRule[] {
    const first = [...this.tenants()].sort()[0];
    return [...this.rules.values()].flatMap((r) => {
      // A query that is not an expression is its own closure; an expression is never Explore's.
      const refs = r.spec.queries
        .filter((q) => q.lang !== 'expression' && hashes.includes(queryHash([q], [q.ref])))
        .map((q) => q.ref)
        .sort();
      return (r.spec.tenant ?? first) !== tenant || refs.length === 0
        ? []
        : [
            {
              uid: r.uid,
              spec: r.spec,
              state: this.states.get(r.uid),
              links: [{ panel: 'explore', refs, ev: { state: 'inSync' } }],
            },
          ];
    });
  }

  /** The rule's link to (board, panel) on its head, else the route's 404. */
  private linkOf(r: Stored, board: string, panel: string): RuleLinkOf {
    const l = (r.spec.links ?? []).find((x) => x.board === board && x.panel === panel);
    if (l === undefined) throw new ApiError('notFound', 'alert rule link not found');
    return l;
  }

  /**
   * As the drift route (#579, #674 §3.5): the link against its board's head, the union by ref of
   * the rule's and the panel's closures of its refs (the panel's skipped without a panel or a
   * closure), and the rule's ETag.
   */
  drift(uid: string, board: string, panel: string): LinkDrift {
    const r = this.head(uid);
    const l = this.linkOf(r, board, panel);
    const head = this.boardHead(board);
    const ev = evaluateLink(head, l, r.spec.queries);
    const title = this.boardTitle(board);
    const safe = (f: () => HashQuery[]): HashQuery[] => {
      try {
        return f();
      } catch {
        return [];
      }
    };
    const ruleSide = safe(() => closure(r.spec.queries, l.refs));
    const pq = head.status === 'live' ? panelQueriesOf(head.spec, panel) : null;
    const found =
      head.status === 'live'
        ? allPanels(head.spec).find((x) => x.panel.id === panel)?.panel
        : undefined;
    const shown = found !== undefined && isDataPanel(found) ? panelQueries(found) : [];
    // Each side's data interval (ADR-0092): the rule's own; the panel's is what a re-sync gives the rule's query.
    const ruleSet = (ref: string) => {
      const scrapeMs = r.spec.queries.find((q) => q.ref === ref)?.scrapeMs;
      return scrapeMs === undefined ? {} : { scrapeMs };
    };
    const panelSide = pq === null ? [] : safe(() => closure(pq, l.refs));
    // What the re-sync brings, and what an expression then reads faster, takes the panel's interval if it is longer.
    const taken = new Map<string, number>();
    const intervals = new Map(shown.map((q) => [q.ref as string, q.dataInterval]));
    const take = (names: readonly string[]) => {
      for (const ref of names) {
        const ms = ruleInterval(r.spec, intervals.get(ref) ?? '');
        if (typeof ms === 'number' && ms > (ruleSet(ref).scrapeMs ?? 0)) taken.set(ref, ms);
      }
    };
    take(broughtRefs(r.spec.queries, panelSide));
    const copied = [
      ...r.spec.queries.filter((q) => !panelSide.some((x) => x.ref === q.ref)),
      ...panelSide,
    ].map(({ ref, lang, text }) => {
      const scrapeMs = taken.get(ref) ?? ruleSet(ref).scrapeMs;
      return { ref, lang, text, ...(scrapeMs === undefined ? {} : { scrapeMs }) };
    });
    take(readFaster(r.spec.queries, copied));
    const panelSet = (ref: string) => {
      const dataInterval = intervals.get(ref);
      const scrapeMs = taken.get(ref);
      return {
        ...(dataInterval === undefined ? {} : { dataInterval }),
        ...(scrapeMs === undefined ? {} : { scrapeMs }),
      };
    };
    const refs = [...new Set([...ruleSide, ...panelSide].map((q) => q.ref))].sort();
    let ruleHash = '';
    try {
      ruleHash = queryHash(r.spec.queries, l.refs);
    } catch {
      ruleHash = '';
    }
    const boardVars = (head.status === 'live' ? (head.spec.variables ?? []) : []).map((v) => ({
      name: v.name,
      ...(v.includeAll === true && v.allMode === undefined ? { all: allValueOf(v) } : {}),
      ...(v.kind === 'text' && v.pattern === true ? { typed: true } : {}),
    }));
    const drift: LinkDrift = {
      etag: String(r.etag),
      link: {
        board,
        panel,
        state: ev.state,
        ...(ev.drift === undefined ? {} : { drift: ev.drift }),
        ...(ev.reason === undefined ? {} : { reason: ev.reason }),
        ...(title === undefined ? {} : { boardTitle: title }),
      },
      ...(head.status === 'live' ? { boardVersion: head.version } : {}),
      source: { ...l.source },
      ruleHash,
      ...(ev.panelHash === undefined ? {} : { panelHash: ev.panelHash }),
      ...(boardVars.length === 0 ? {} : { boardVars }),
      refs: refs.map((ref) => {
        const a = ruleSide.find((q) => q.ref === ref);
        const b = panelSide.find((q) => q.ref === ref);
        const same = a !== undefined && b !== undefined && a.lang === b.lang && a.text === b.text;
        return {
          ref: ref as LinkDrift['refs'][number]['ref'],
          ...(a === undefined ? {} : { rule: { lang: a.lang, text: a.text, ...ruleSet(ref) } }),
          ...(b === undefined ? {} : { panel: { lang: b.lang, text: b.text, ...panelSet(ref) } }),
          same,
        };
      }),
    };
    // An expression of the rule whose interval the re-sync raises to its inputs' (ADR-0092).
    const { queries } = resyncedSpec(r.spec, drift);
    return {
      ...drift,
      refs: drift.refs.map((x) => {
        const ms = queries.find((q) => q.ref === x.ref)?.scrapeMs;
        return x.panel === undefined || ms === undefined || ms === ruleSet(x.ref).scrapeMs
          ? x
          : { ...x, panel: { ...x.panel, scrapeMs: ms } };
      }),
    };
  }

  /**
   * As the re-sync route with `expect` (#674 §3.5): 404; a stale ETag `RuleConflictError`; unlinked
   * `conflict` (hint `unlinked`); in sync unchanged; a drifted link whose board version or panel
   * hash is not `expect`'s `conflict` (hint `panelChanged`); else `resyncedSpec`, checked as a save,
   * as version n+1. What refuses it is Compare's `resyncRefusals`; no scope checks.
   */
  resync(
    uid: string,
    etag: string,
    board: string,
    panel: string,
    expect: ResyncExpect,
  ): { rule: AlertRule; changed: boolean } {
    const r = this.head(uid);
    this.linkOf(r, board, panel);
    if (etag !== String(r.etag)) throw new RuleConflictError(this.rule(r), null);
    const d = this.drift(uid, board, panel);
    if (d.link.state === 'unlinked') {
      throw conflict('unlinked', 'the linked panel is not on the board');
    }
    if (d.link.state === 'inSync') return { rule: this.rule(r), changed: false };
    if (d.boardVersion !== expect.boardVersion || d.panelHash !== expect.panelHash) {
      throw conflict('panelChanged', 'the panel changed since it was compared');
    }
    const spec = resyncedSpec(r.spec, d);
    const fields = resyncRefusals(r.spec, spec, d);
    if (fields.length > 0) {
      throw new ApiError('invalid', 'invalid alert rule', { fields });
    }
    this.check(spec);
    const next = this.nextVersion(r, spec);
    return { rule: this.rule(next), changed: true };
  }

  get(uid: string): AlertRule {
    return this.rule(this.head(uid));
  }

  /**
   * As the server (#629): a key sent again with the same canonical spec answers the first
   * create's answer as it was (`replayed`, whatever the rule became since); with another spec
   * `conflict` (`idempotency_key_reused`). The stub's keys never expire.
   */
  create(spec: AlertRuleSpec, idempotencyKey?: string, paused = false): CreatedAlertRule {
    this.check(spec);
    // The key's request hash binds the paused flag (#627).
    const canon = `${canonicalJson(spec)}${paused ? '\u0000paused' : ''}`;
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
    const r: Stored = {
      uid,
      version: 1,
      etag: 1,
      paused,
      updatedAt: this.tick(),
      spec: structuredClone(spec),
    };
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
    if (etag !== String(head.etag)) {
      throw new RuleConflictError(this.rule(head), structuredClone(spec));
    }
    if (canonicalJson(head.spec) === canonicalJson(spec)) {
      return { rule: this.rule(head), changed: false };
    }
    return { rule: this.rule(this.nextVersion(head, structuredClone(spec))), changed: true };
  }

  /**
   * As the server's detach (#530 §4): the stub's caller reads every rule, so it needs If-Match (a
   * null `etag` is 428 `invalid`, a stale one `RuleConflictError`); a link not on the head is
   * `notFound`; the head without the link is the next version.
   */
  detach(uid: string, etag: string | null, board: string, panel: string): DetachOutcome {
    const head = this.head(uid);
    if (etag === null) throw new ApiError('invalid', 'If-Match is required');
    if (etag !== String(head.etag)) throw new RuleConflictError(this.rule(head), null);
    const spec = detachFromPanel(head.spec, board, panel);
    if ((spec.links ?? []).length === (head.spec.links ?? []).length) {
      throw new ApiError('notFound', 'alert rule link not found');
    }
    const rule = this.rule(this.nextVersion(head, spec));
    return { kind: 'saved', rule, changed: true, etag: rule.etag };
  }

  /** The rule's next version: `spec`, version and ETag + 1, paused as it was. */
  private nextVersion(head: Stored, spec: AlertRuleSpec): Stored {
    const r: Stored = {
      ...head,
      version: head.version + 1,
      etag: head.etag + 1,
      updatedAt: this.tick(),
      spec,
    };
    this.rules.set(head.uid, r);
    return r;
  }

  /**
   * As the pause and resume routes (#616): a stale `etag` `RuleConflictError`; the rule already in
   * that state unchanged; else the ETag + 1, no new version.
   */
  setPaused(uid: string, etag: string, paused: boolean): { rule: AlertRule; changed: boolean } {
    const head = this.head(uid);
    if (etag !== String(head.etag)) throw new RuleConflictError(this.rule(head), null);
    if (head.paused === paused) return { rule: this.rule(head), changed: false };
    const r: Stored = { ...head, paused, etag: head.etag + 1 };
    this.rules.set(uid, r);
    return { rule: this.rule(r), changed: true };
  }

  /**
   * As the pin route (#579 §4, in its order of checks): 404; a stale `etag`
   * `RuleConflictError`; the target's shape, an unknown ref, `links.tooMany`, `duplicate` and
   * `newPanel.ref`; then the board's: `board.unknown`, an existing panel's `panel.unknown`,
   * `panel.notData`, `lang.mismatch` and `panel.refMissing`, a new panel's `board.full`. A new
   * panel (`addPanel` puts it on the board as its next version) is a line chart titled as the rule
   * showing the closure of the condition ref; the link's source is the board's version and the
   * panel's hash. The rule is saved as the next version with the link added.
   */
  pin(
    uid: string,
    etag: string,
    p: AlertRulePin,
    saveBoard: (board: string, spec: BoardSpec) => number,
  ): { rule: AlertRule; changed: boolean } {
    const head = this.head(uid);
    if (etag !== String(head.etag)) throw new RuleConflictError(this.rule(head), null);
    const spec = head.spec;
    const links = spec.links ?? [];
    const newPanel = p.newPanel === true;
    const refs = p.refs ?? [];
    if ((p.panel !== undefined) === newPanel) throw pinRefused('', 'target.invalid');
    if (p.panel !== undefined && p.refs === undefined) throw pinRefused('/refs', 'refs.required');
    if (newPanel && p.refs !== undefined) throw pinRefused('/refs', 'refs.unexpected');
    refs.forEach((r, j) => {
      if (!spec.queries.some((q) => q.ref === r)) {
        throw pinRefused(`/refs/${String(j)}`, 'ref.unknown');
      }
    });
    if (links.length >= PIN_LINKS_MAX) throw pinRefused('', 'links.tooMany');
    if (!newPanel && links.some((l) => l.board === p.board && l.panel === p.panel)) {
      throw pinRefused('/panel', 'duplicate');
    }
    const ref = spec.condition.ref;
    const shown = ref === undefined ? [] : closure(spec.queries, [ref]);
    if (newPanel && shown.length === 1 && shown[0]?.ref !== 'A') {
      throw pinRefused('/newPanel', 'newPanel.ref');
    }
    const board = this.boardHead(p.board);
    if (board.status !== 'live') throw pinRefused('/board', 'board.unknown');
    const link =
      newPanel && ref !== undefined
        ? this.addPanel(p.board, board.spec, spec.title, spec.queries, shown, ref, saveBoard)
        : existingPanelLink(p.board, board.spec, board.version, p.panel ?? '', refs, spec);
    const next = this.nextVersion(head, { ...spec, links: [...links, link] });
    return { rule: this.rule(next), changed: true };
  }

  /**
   * The rule's new chart on `board` (#579 §4): a line panel titled as the rule showing `shown` (one
   * query as its query, more as queries), 12 × 8 at x 0 below the last panel of the first section
   * (else of the top-level panels), with an id new to the board; the board saved as its next
   * version. Its link to the panel with `ref`, sourced from that version and the panel's hash.
   */
  private addPanel(
    board: string,
    bs: BoardSpec,
    title: string,
    queries: AlertRuleSpec['queries'],
    shown: readonly HashQuery[],
    ref: string,
    saveBoard: (board: string, spec: BoardSpec) => number,
  ): RuleLinkOf {
    const ids = new Set(allPanels(bs).map((x) => x.panel.id));
    if (ids.size >= BOARD_PANELS_MAX) throw pinRefused('/board', 'board.full');
    let id = newPanelId();
    while (ids.has(id) || this.linkedPanel(board, id)) id = newPanelId();
    const first = bs.sections[0];
    const container = first === undefined ? bs.panels : first.panels;
    const y = container.reduce((m, x) => Math.max(m, x.grid.y + x.grid.h), 0);
    // The closure's queries as the rule holds them (their languages typed).
    const qs = shown.flatMap((h) => {
      const q = queries.find((x) => x.ref === h.ref);
      return q === undefined || !isPanelLang(q.lang)
        ? []
        : [
            {
              ref: q.ref as QueryRef,
              lang: q.lang,
              text: q.text,
              // An expression has none on a panel (ADR-0092).
              ...(q.scrapeMs === undefined || q.lang === 'expression'
                ? {}
                : { dataInterval: intervalText(q.scrapeMs) }),
            },
          ];
    });
    // One query is the panel's query (a data query: a one-query closure has no expression).
    const one = qs.length === 1 ? qs[0] : undefined;
    const panel: DataPanelSpec = {
      id,
      title,
      grid: { x: 0, y, w: NEW_PANEL_W, h: NEW_PANEL_H },
      ...(one !== undefined && one.lang !== 'expression'
        ? {
            query: {
              lang: one.lang,
              text: one.text,
              ...(one.dataInterval === undefined ? {} : { dataInterval: one.dataInterval }),
            },
          }
        : { queries: qs }),
      vis: { kind: 'line' },
    };
    const next: BoardSpec =
      first === undefined
        ? { ...bs, panels: [...bs.panels, panel] }
        : {
            ...bs,
            sections: [{ ...first, panels: [...first.panels, panel] }, ...bs.sections.slice(1)],
          };
    const version = saveBoard(board, next);
    const pq = panelQueries(panel).map((q) => ({ ref: q.ref, lang: q.lang, text: q.text }));
    return {
      board,
      panel: id,
      refs: [ref],
      origin: false,
      source: { boardVersion: version, queryHash: queryHash(pq, [ref]) },
    };
  }

  /** Whether a rule's link names panel `id` of `board` (a new panel's id is new to them too). */
  private linkedPanel(board: string, id: string): boolean {
    return [...this.rules.values()].some((r) =>
      (r.spec.links ?? []).some((l) => l.board === board && l.panel === id),
    );
  }

  remove(uid: string, etag: string): void {
    const head = this.head(uid);
    if (etag !== String(head.etag)) throw new RuleConflictError(this.rule(head), null);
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

  /** The filters the facets count over: all but `link`, `state` and the cursor (#529). */
  private filtered(r: Stored, req: RuleListRequest): boolean {
    const s = r.spec;
    const has = (v: string | undefined): v is string => v !== undefined && v !== '';
    if (has(req.board)) {
      const live = this.boardTitle(req.board) !== undefined;
      if (!live || !(s.links ?? []).some((l) => l.board === req.board)) return false;
    }
    if (has(req.team) && s.ownerTeam !== req.team) return false;
    if (has(req.folder) && req.folder !== ROOT_FOLDER.uid) return false;
    if (req.kind !== undefined && req.kind.length > 0 && !req.kind.includes(s.kind)) return false;
    if (
      req.severity !== undefined &&
      req.severity.length > 0 &&
      !req.severity.includes(s.severity)
    ) {
      return false;
    }
    return this.matches(r, req.q);
  }

  /**
   * As the server's export (#672 §3.3): every rule `list` would show for `req`, as canonical YAML
   * documents by uid (byte order); over 500 rules `ExportTooBroadError` (`export.tooMany`).
   */
  export(req: Omit<RuleListRequest, 'cursor'>): string {
    const uids: string[] = [];
    let cursor: string | null = null;
    do {
      const page = this.list(cursor === null ? req : { ...req, cursor });
      uids.push(...page.items.map((i) => i.uid));
      cursor = page.nextCursor;
    } while (cursor !== null);
    if (uids.length > EXPORT_MAX) {
      throw new ExportTooBroadError('export.tooMany', uids.length, EXPORT_MAX);
    }
    return uids
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((uid) => ruleYamlDocument(uid, ROOT_FOLDER.uid, this.head(uid).spec))
      .join('');
  }

  /**
   * The demo's import (#682 §3.6): a document whose `uid:` line names a known rule is
   * `unchanged`, any other `create`; the digest is zeros and a commit writes nothing (the stub
   * keeps no YAML reader).
   */
  importReport(yaml: string, dryRun: boolean): RuleImportReport {
    const uids = [...yaml.matchAll(/^ {2}uid: "([^"]*)"$/gm)].map((m) => m[1] ?? '');
    const items = uids.map((uid, index): RuleImportItem => ({
      index,
      line: 1,
      uid,
      action: this.rules.has(uid) ? 'unchanged' : 'create',
    }));
    const n = (a: RuleImportItem['action']): number => items.filter((i) => i.action === a).length;
    return {
      dryRun,
      committable: true,
      digest: `sha256:${'0'.repeat(64)}`,
      counts: { create: n('create'), update: 0, unchanged: n('unchanged'), restore: 0, refused: 0 },
      items,
    };
  }

  list(req: RuleListRequest): RulePage {
    const all = [...this.rules.values()]
      .filter((r) => this.filtered(r, req))
      .sort((a, b) => b.updatedAt - a.updatedAt || (a.uid < b.uid ? -1 : 1));
    const linked = (r: Stored) => (r.spec.links ?? []).length > 0;
    const has = (r: Stored, state: 'unlinked' | 'drifted') =>
      this.evals(r.spec).some((x) => x.ev.state === state);
    const facets = {
      linked: all.filter(linked).length,
      standalone: all.filter((r) => !linked(r)).length,
      unlinked: all.filter((r) => has(r, 'unlinked')).length,
      drifted: all.filter((r) => has(r, 'drifted')).length,
    };
    const wanted = req.state ?? [];
    const shown = all
      .filter((r) =>
        req.link === undefined
          ? true
          : req.link === 'unlinked' || req.link === 'drifted'
            ? has(r, req.link)
            : linked(r) === (req.link === 'linked'),
      )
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

  /**
   * As the server's filter options (#529): the teams, the folder (root) or the seed boards linked by
   * the rules, whose label or value contains `q` (ASCII case-insensitive), by label then value,
   * at most `limit` strictly after `cursor` (the last key, as JSON).
   */
  options(
    field: RuleOptionField,
    q: string,
    cursor: string | null,
    limit = OPTIONS_PAGE,
  ): RuleFilterOptionPage {
    const byValue = new Map<string, RuleFilterOption>();
    for (const r of this.rules.values()) {
      if (field === 'team') {
        byValue.set(r.spec.ownerTeam, { value: r.spec.ownerTeam, label: r.spec.ownerTeam });
      } else if (field === 'folder') {
        byValue.set(ROOT_FOLDER.uid, {
          value: ROOT_FOLDER.uid,
          label: ROOT_FOLDER.title,
          detail: ROOT_FOLDER.uid,
        });
      } else {
        for (const l of r.spec.links ?? []) {
          const title = this.boardTitle(l.board);
          if (title === undefined) continue;
          byValue.set(l.board, {
            value: l.board,
            label: title,
            detail: `${this.folderTitle(l.board)} · ${l.board}`,
          });
        }
      }
    }
    const needle = lower(q);
    const key = (o: RuleFilterOption): string => JSON.stringify([o.label, o.value]);
    const cmp = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);
    const byKey = (a: RuleFilterOption, b: RuleFilterOption): number =>
      cmp(a.label, b.label) || cmp(a.value, b.value);
    const after = cursor === null ? null : optionCursor(cursor);
    const all = [...byValue.values()]
      .filter((o) => lower(o.label).includes(needle) || lower(o.value).includes(needle))
      .sort(byKey)
      .filter((o) => after === null || byKey(o, { label: after[0], value: after[1] }) > 0);
    const items = all.slice(0, limit);
    const last = items.at(-1);
    return { items, next: all.length > limit && last !== undefined ? key(last) : null };
  }

  /**
   * Adds each spec that passes a save's checks (the `pulsus-dash.stub.rules` hook), with what is in its place in `states`
   * (`pulsus-dash.stub.ruleStates`).
   */
  seed(specs: readonly unknown[], states: readonly unknown[]): void {
    specs.forEach((spec, i) => {
      try {
        const { uid } = this.create(spec as AlertRuleSpec);
        const { managedBy, ...state } = (states[i] ?? {}) as Partial<StubRuleState> & {
          readonly managedBy?: string;
        };
        if (state.state !== undefined) this.setState(uid, state as StubRuleState);
        if (managedBy !== undefined) this.managed.set(uid, managedBy);
      } catch {
        // A spec the save refuses is skipped.
      }
    });
  }

  preview(
    body: { readonly draft: PreviewDraft; readonly from: number; readonly to: number },
    seriesOf: (timestamps: Float64Array, query: string) => SeriesFrame[],
    complete: Completeness,
  ): RulePreview {
    return stubPreview(body, seriesOf, complete);
  }
}

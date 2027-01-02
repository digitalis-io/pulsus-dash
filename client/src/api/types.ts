/**
 * The client's API types (§3.2 of plan #57, §3.1 of plan #61 Part B). `StubApi` serves `npm run dev`
 * and the tests; `HttpApi` is the BFF client over the types generated from the OpenAPI document
 * (ADR-0015, #59, #61, #62).
 */
import type { components } from './gen/schema';
import type { TimeWindow } from '../engine/api';
import type {
  Completeness,
  LogqlPlannedQuery,
  PlannedQuery,
  RangeResult,
  RankStat,
  RulePreviewPlanned,
  RulePreviewResult,
  ScopeStamp,
} from '../data/decode';
import type { AlertRuleSpec } from '../alerts/spec';
import type { Group, IncidentHistory } from '../alerts/core/figures';

export type { LogqlPlannedQuery, PlannedQuery };

export type Role = 'admin' | 'editor' | 'responder' | 'viewer';

export interface User {
  id: string;
  name: string;
  email: string;
  role: Role;
}

/** The data-source check state of a tenant binding (T06-025). */
export type DataSourceState = 'notChecked' | 'ok' | 'unreachable' | 'unauthorised' | 'error';

export interface DataSourceStatus {
  state: DataSourceState;
  /** ms; absent while not checked. */
  checkedAtMs?: number;
}

/**
 * One variable's value on the query routes (OpenAPI QueryVars, plan #289 §3.4): a plain string for
 * a variable the board does not define (written as given), the literal picks of a defined one, or
 * All, its regex. The server writes a structured value only where T07-031 allows it.
 */
export type VarValue = string | { readonly values: readonly string[] } | { readonly all: string };

/**
 * A label filter (OpenAPI LabelFilter, #193): the board's `f=<key>=<value>`, which the server adds
 * to every selector as an equality matcher. Sent as `{name, value}`; omitted when there is none.
 */
export interface LabelFilter {
  readonly key: string;
  readonly value: string;
}

/** The `k` highest series by `by`, or those with the keys of `keep`. */
export interface TopRequest {
  readonly k: number;
  readonly by: RankStat;
  readonly keep?: readonly string[];
  /** An answer of nothing but a histogram's buckets isn't cut: it is drawn as one picture. */
  readonly buckets?: boolean;
  /** What else is given of the series that are left out (T07-044): what they add up to, or the range of all in place of any. */
  readonly rest?: 'sum' | 'range';
  /** What an earlier answer said of a source that doesn't give all series: it isn't asked for them again. */
  readonly many?: {
    readonly series: number;
    /** The moment of its choice: the same one gives the same series. Omitted: the end of the range. */
    readonly asOfMs?: number;
    /** It only chooses for each moment. */
    readonly eachMoment?: boolean;
  };
}

/** A range query: the raw text and the inputs the server plans it with (ADR-0021). */
export interface RangeRequest {
  query: string;
  fromMs: number;
  toMs: number;
  widthPx: number;
  timeoutMs?: number;
  vars?: Readonly<Record<string, VarValue>>;
  /** The label filters (#193); omitted or [] = none. */
  filters?: readonly LabelFilter[];
  /** The rate chip; omitted = on. */
  rate?: boolean;
  /** A PromQL ladder step the server validates and plans with (#304 §A.1); omitted = from the width. */
  stepMs?: number;
  /** How often the query's data arrives, for its rate windows (ADR-0092); omitted = 15 s. */
  scrapeMs?: number;
  /** The window the range macros see (#304 §A.1); omitted = `toMs − fromMs`. */
  rangeMs?: number;
  /** Stable top-k (#543): the statistic a top-k ranks by over the range; omitted = per step. */
  rank?: RankStat;
  /** With `rank` (#549): rank on finite samples only, as a reducing panel's reducer; omitted = no. */
  rankFinite?: boolean;
  /** Cuts the answer to its highest series (T07-043); omitted = all. */
  top?: TopRequest;
  /** The fetch priority (never in the body). */
  priority?: 'high' | 'auto' | 'low';
  /**
   * Called when the response's headers arrive (never in the body; #562): the range store keeps a
   * released visible pass that is already answering. It fires before the body is read.
   */
  onHeaders?: () => void;
}

/** A LogQL range request (plan #65 Part B §3.5, plan #116 §3.8). */
export interface LogsRequest {
  query: string;
  fromMs: number;
  toMs: number;
  widthPx: number;
  /** The least step on the route's ladder (ADR-0092); omitted = none. */
  minStepMs?: number;
  /** As `RangeRequest.scrapeMs`. */
  scrapeMs?: number;
  limit?: number;
  direction?: 'backward' | 'forward';
  cursor?: string;
  timeoutMs?: number;
  /** Variable values; the server substitutes them (plan #116). */
  vars?: Readonly<Record<string, VarValue>>;
  /** The label filters (#193); omitted or [] = none. */
  filters?: readonly LabelFilter[];
}

/** A log volume request. */
export interface VolumeRequest {
  query: string;
  fromMs: number;
  toMs: number;
  widthPx: number;
  timeoutMs?: number;
  vars?: Readonly<Record<string, VarValue>>;
  /** The label filters (#193); omitted or [] = none. */
  filters?: readonly LabelFilter[];
}

/** A log patterns baseline (T26-042): the previous window, or the window 1 or 7 days earlier. */
export type PatternBaseline = 'prev' | '1d' | '7d';
/** A pattern's status against the baseline (T26-042, T26-047). */
export type PatternStatus = 'new' | 'seen' | 'unverified';

/** A log patterns request (T26 §5.5, #376). */
export interface PatternsRequest {
  query: string;
  fromMs: number;
  toMs: number;
  baseline: PatternBaseline;
  /** 1…200, each ≤ 512 bytes: the loaded source's statuses (#377). */
  templates?: readonly string[];
  timeoutMs?: number;
  vars?: Readonly<Record<string, VarValue>>;
  /** The label filters (#193); omitted or [] = none. */
  filters?: readonly LabelFilter[];
}

/** What the route's baseline diff covered (`completeness.pattern_coverage`, T26-042). */
export interface PatternCoverage {
  listCap: number;
  verifyCap: number;
  candidates: number;
  verifiedNew: number;
  verifiedSeen: number;
  unverified: number;
  saturated: boolean;
}

/** One pattern of the window: its template, total, 60 bins and status (T26-042). */
export interface PatternRow {
  template: string;
  total: number;
  bins: readonly number[];
  status: PatternStatus;
}

interface PatternDiff {
  planned: LogqlPlannedQuery;
  baselineEmpty: boolean;
  truncated: boolean;
  completeness: Completeness;
  /** `completeness.approximation`, or null. */
  approximation: 'pattern_diff' | null;
  /** `completeness.pattern_coverage`, or null. */
  coverage: PatternCoverage | null;
}

/** A patterns answer (T26 §5.5): the server source, the statuses, or the loaded source's marker. */
export type PatternsResult =
  | ({ kind: 'patterns'; stepMs: number; patterns: readonly PatternRow[] } & PatternDiff)
  | ({ kind: 'statuses'; statuses: readonly PatternStatus[] } & PatternDiff)
  | { kind: 'pipeline'; planned: LogqlPlannedQuery };

export interface InstantRequest {
  query: string;
  atMs: number;
  timeoutMs?: number;
  vars?: Readonly<Record<string, VarValue>>;
  /** The label filters (#193); omitted or [] = none. */
  filters?: readonly LabelFilter[];
  /** The step of `$__interval`, `$__rate_interval` and the rate rewrite; omitted = none. */
  stepMs?: number;
  /** As `RangeRequest.scrapeMs`. */
  scrapeMs?: number;
  /**
   * The window's length, to − from, for `$__range`, `$__range_s` and `$__range_ms` (#563);
   * omitted = none, and a range macro is refused.
   */
  rangeMs?: number;
}

/** A board variable's values (`POST /variables/values`, plan #289 §3.5). */
export interface VariableValuesRequest {
  readonly lang: QueryLang;
  /** `label_values(label)` or `label_values(selector, label)`. */
  readonly query: string;
  readonly fromMs: number;
  readonly toMs: number;
  readonly vars?: Readonly<Record<string, VarValue>>;
  /** 1..10 000; omitted = 1 000. */
  readonly limit?: number;
}

/** The answer of `POST /variables/values`. */
export interface VariableValues {
  /** The label and the substituted selector (null: `label_values(label)`). */
  readonly planned: { readonly label: string; readonly match: string | null };
  readonly values: readonly string[];
  readonly truncated: boolean;
}

/** The window and selectors of a `/prom/*` metadata read (plan #63 §3.1). */
export interface PromMatchRequest {
  readonly fromMs: number;
  readonly toMs: number;
  /** Repeated `match`, in order; omitted when empty. */
  readonly match?: readonly string[];
  /** 1..10 000; omitted = the BFF's default (1 000). */
  readonly limit?: number;
}

/** A log label lookup (`GET /logs/labels`, `/logs/label/{name}/values`; plan #66 Part A §3.2). */
export interface LogMatchRequest {
  readonly fromMs: number;
  readonly toMs: number;
  /** One stream selector, as written (never substituted); omitted when absent or ''. */
  readonly query?: string;
  /** 1..10 000; omitted = the BFF's default (1 000). */
  readonly limit?: number;
}

export interface Tenant {
  slug: string;
  name: string;
  /** The effective data-scope version for the session principal (ADR-0038, #304 §A.2). */
  scopeEpoch?: string;
  /** Its order: higher is newer. */
  scopeSeq?: number;
  dataSource?: DataSourceStatus;
}

export interface ServerInfo {
  version: string;
  commit: string;
}

export interface Org {
  name: string;
}

export interface Session {
  user: User;
  org: Org;
  /** The user's tenant bindings. */
  tenants: Tenant[];
  defaultTenant: string;
  /** The BFF build; null in stub mode. */
  server: ServerInfo | null;
  /** False while sign-in is off (#60). */
  canSignOut: boolean;
  /** What the user's role allows; absent while sign-in is off: everything (`app/can.ts`). */
  permissions?: readonly string[];
  /**
   * The board range scheduler's caps over HTTP/2 or HTTP/3 (config `client.http2_*`, #554);
   * absent from an old BFF or the stub.
   */
  http2Limits?: { readonly inFlight: number; readonly lowInFlight: number };
}

type S = components['schemas'];

/** A pin request (#579, #627): an existing panel with refs, or a new panel. */
export type AlertRulePin = S['AlertRulePin'];
/** A panel as the OpenAPI document has it: `query` optional, any kind (board spec v5). */
type RawPanel = S['Panel'];
export type GridPos = S['Grid'];
export type TimeRangeSpec = S['TimeRange'];
export type PanelQuery = S['Query'];
/** `'promql' | 'logql'`. */
export type QueryLang = PanelQuery['lang'];
export type PanelVis = RawPanel['vis'];
/** The data kinds `auto` … `pie`, and the widgets `text` and `clock` (board spec v5). */
export type PanelVisKind = PanelVis['kind'];
/** The widget kinds (T24-002): no query, chart or Inspector; `boardList` by board spec v6 (#216). */
export type WidgetKind = Extract<PanelVisKind, 'text' | 'clock' | 'boardList'>;
export type DataVisKind = Exclude<PanelVisKind, WidgetKind>;
/** A panel's `vis.options` (board spec v3, T22 §6.1; the widget keys by v5, T24 §5.1). */
export type VisOptions = NonNullable<PanelVis['options']>;
/** A panel's stored value axes (board spec v24, T27 §6, #408). */
export type PanelAxes = S['Axes'];
/** One stored value axis (board spec v24). */
export type PanelAxis = S['Axis'];
/** A panel's field configuration (board spec v31, #421), of the kinds in `FIELD_KIND_PROPS` (T28 §6). */
export type FieldConfig = S['FieldConfig'];
export type FieldOverride = S['FieldOverride'];
export type FieldMatcher = S['FieldMatcher'];
export type FieldProps = S['FieldProps'];
/** A field's own colour (board spec v42, T28-004). */
export type FieldColour = S['FieldColour'];
/** What one of a field's values shows (board spec v43, T28-005). */
export type FieldMapping = S['FieldMapping'];
/** One line series' own style (board spec v34, #565, T28 §6). */
export type LineStyleOptions = S['LineStyleOptions'];
export type FieldDefaults = S['FieldDefaults'];
/** A text widget's code language (T24 §5.1). */
export type CodeLanguage = NonNullable<VisOptions['language']>;
export type ClockZone = S['ClockZone'];
export type ClockCountdown = S['ClockCountdown'];

/** One query of a multi-query panel (board spec v15, #204): ref A–D, `promql`, `logql` or `expression`. */
export type PanelQueryRef = S['PanelQueryRef'];

/**
 * The panels of a valid spec (plan #198 Part 1 §3.3): a data panel has a query, or from board spec
 * v15 its `queries` A–D (#204), exactly one of the two (the validators' rule); a widget has
 * neither. Read them through `boards/panelQueries.ts` (`panelQueries`, `primaryQuery`); every
 * reader takes a `DataPanelSpec` (`isDataPanel` narrows), so the compiler guards them all.
 */
export interface DataPanelSpec extends Omit<RawPanel, 'vis'> {
  vis: PanelVis & { kind: DataVisKind };
}
export interface WidgetPanelSpec extends Omit<RawPanel, 'query' | 'queries' | 'vis'> {
  query?: never;
  queries?: never;
  vis: PanelVis & { kind: WidgetKind };
}
export type PanelSpec = DataPanelSpec | WidgetPanelSpec;
export interface SectionSpec extends Omit<S['Section'], 'panels'> {
  panels: PanelSpec[];
}
/** A board variable (board spec v9, #289): kind query, custom or constant. */
export type BoardVariable = S['BoardVariable'];
export type VariableKind = BoardVariable['kind'];
export type VariableSort = NonNullable<BoardVariable['sort']>;

export interface BoardSpec extends Omit<S['BoardSpec'], 'panels' | 'sections'> {
  panels: PanelSpec[];
  sections: SectionSpec[];
}

/** A board of the organisation (boards are not per tenant; the tenant picks the data source). */
export interface BoardSummary {
  uid: string;
  title: string;
  version: number;
  /** ISO-8601 UTC. */
  updatedAt: string;
  /** `updated_by.name`. */
  updatedBy: string;
  /** In the caller's Personal area (#879). */
  personal?: true;
}

/** A board in the principal's Starred or Recent list (`BoardRef` of the boards API). */
export interface BoardRef {
  uid: string;
  title: string;
  /** In the caller's Personal area (#879). */
  personal?: true;
}

/** A board list widget's source (T24 §5.5, T24-021). */
export type BoardListMode = 'starred' | 'recent' | 'search' | 'tag';

/** A row of `GET /boards`: the summary and the board's tags (null: stale, or an old server). */
export type BoardListItem = BoardSummary & { readonly tags: readonly string[] | null };

/**
 * One answer of `GET /boards` (T24 §5.7). `applied` is what the server applied, null from an old
 * server (one without board search); `tagsStale` counts the org's boards whose tags are not known.
 */
export interface BoardPage {
  readonly items: readonly BoardListItem[];
  /** True when the list stops at the 1 000 most recently updated matching boards. */
  readonly truncated: boolean;
  readonly applied: { readonly q?: string; readonly tag?: string } | null;
  readonly tagsStale: number;
}

/** One answer of Starred or Recent; `applied` null = an old server (`truncated` then false). */
export interface RefPage {
  readonly items: readonly BoardRef[];
  readonly truncated: boolean;
  readonly applied: Readonly<Record<string, never>> | null;
}

/** The board head: its summary, the etag to save against and the spec. */
/** An event marker as the annotations API sends it (plan #64 Part C §3.5). */
export type Annotation = components['schemas']['Annotation'];
export type AnnotationList = components['schemas']['AnnotationList'];

export interface Board extends BoardSummary {
  etag: string;
  spec: BoardSpec;
}

export interface SaveResult {
  board: Board;
  /** False when the saved spec equals the head (no new version). */
  changed: boolean;
}

/** One problem of a spec: a JSON pointer and a message key (`field.<key>` in the catalogue). */
export interface FieldError {
  pointer: string;
  messageKey: string;
  /** The line of an imported file. */
  line?: number;
}

export type { TimeWindow };

/**
 * The kinds of `ApiError`. Common: `notFound`, `unauthorised`, `network`, `notImplemented`,
 * `unknown`. Boards (#61): `conflict` (a stale etag) and `invalid` (spec problems in `fields`).
 * Queries (#62 §4.5): `queryInvalid`, `tooBroad`, `timeout`, `unavailable`, `busy` and
 * `badResponse`, with what the BFF said in `detail`.
 */
export type ApiErrorKind =
  | 'notFound'
  | 'unauthorised'
  | 'network'
  | 'notImplemented'
  | 'unknown'
  | 'conflict'
  | 'invalid'
  | 'queryInvalid'
  | 'tooBroad'
  | 'timeout'
  | 'unavailable'
  | 'busy'
  | 'badResponse'
  | 'queryTooLong'
  /** The answer came, but the part of the page that reads it could not be loaded: only a reload may help. */
  | 'partNotLoaded'
  /** Plan #68 D2: a malformed or invalid DSF body (T04-010), never retried. */
  | 'internal'
  /** A 403 `scope_denied` (T12-018): the range store drops the tenant (#304 §4.5). */
  | 'scopeDenied'
  /** A 403 `forbidden` (T06 §5.2): the caller lacks a permission (#530); see `ForbiddenError`. */
  | 'forbidden';

/** What the BFF said about a failed query (§4.5 of plan #62). */
export interface ApiErrorDetail {
  queryId?: string;
  /** Byte offset into the raw query text (T09-009; the server maps it, ADR-0021 §3). */
  position?: number;
  hint?: Readonly<Record<string, unknown>>;
  /**
   * What the server planned, on every error raised after planning: the PromQL or the LogQL plan.
   * Readers that serve both languages use only `query`, `expanded` and `bytes`.
   */
  planned?: PlannedQuery | LogqlPlannedQuery;
}

/** The optional parts of an `ApiError`. */
export interface ApiErrorExtra {
  /** The spec problems of an `invalid` error, or what is wrong with a query, by its key. */
  fields?: readonly FieldError[];
  /** The BFF's answer to a failed query or check. */
  detail?: ApiErrorDetail;
  /** The scope epoch and sequence the BFF used (#304 §A.2); absent: none sent. */
  scope?: ScopeStamp;
}

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  /** The spec problems; empty unless `kind` is `invalid`, or `queryInvalid` or `unknown` with a key of the server's. */
  readonly fields: readonly FieldError[];
  /** `{}` unless a query or check failed with something to say. */
  readonly detail: ApiErrorDetail;
  /** The scope the BFF used for the failed request (#304 §A.2); null: none sent. */
  scope: ScopeStamp | null;

  constructor(kind: ApiErrorKind, message: string, extra: ApiErrorExtra = {}) {
    super(message);
    this.name = 'ApiError';
    this.kind = kind;
    this.fields = extra.fields ?? [];
    this.detail = extra.detail ?? {};
    this.scope = extra.scope ?? null;
  }
}

/** A save or delete against a stale etag (409); `current` is the board head now. */
export class BoardConflictError extends ApiError {
  readonly current: Board;

  constructor(current: Board, message = 'board changed since it was read') {
    super('conflict', message);
    this.name = 'BoardConflictError';
    this.current = current;
  }
}

export function isApiError(e: unknown, kind?: ApiErrorKind): e is ApiError {
  return e instanceof ApiError && (kind === undefined || e.kind === kind);
}

/** A folder of boards (#877): at the top level `parent` is `ROOT_FOLDER` or `PERSONAL_FOLDER`. */
export type Folder = Readonly<S['Folder']>;
/** A board in the folder tree: at the top level `folder` is `ROOT_FOLDER` or `PERSONAL_FOLDER`. */
export type TreeBoard = Readonly<S['TreeBoard']>;
/** Every folder and board the caller sees; `truncated` when boards past the first 2,000 of an area were cut. */
export interface BoardTree {
  readonly folders: readonly Folder[];
  readonly boards: readonly TreeBoard[];
  readonly truncated: boolean;
  /** Personal boards are kept from other people. Only `true` says so (#879): a server may leave it out. */
  readonly private?: boolean;
}
export interface FolderChange {
  readonly title?: string;
  readonly parent?: string;
  /** Move to Personal although others lose something (#879). */
  readonly confirm?: true;
  /** Move from a private Personal to Shared (IA-029): the boards everyone will see, as the user agreed. */
  readonly shares?: number;
}
/** Where a deleted folder's contents went and how many. */
export type FolderDeleted = Readonly<S['FolderDeleted']>;
/** The top level of the area Shared: never listed as a folder. */
export const ROOT_FOLDER = 'root';
/** The top level of the caller's own area, Personal (#879), wherever `ROOT_FOLDER` is taken. */
export const PERSONAL_FOLDER = 'personal';

/** An alert rule head (#528 §3.1): the route's `AlertRule` with the client's spec type. */
export type AlertRule = Omit<S['AlertRule'], 'spec'> & { readonly spec: AlertRuleSpec };

/**
 * A create's answer (#629): `replayed` when an earlier create with the same Idempotency-Key made
 * the rule, and this is that create's answer as it was then (the rule may have changed or gone).
 */
export type CreatedAlertRule = AlertRule & { readonly replayed?: true };
export type AlertRuleSummary = S['AlertRuleSummary'];
/**
 * A rule of the list with its state, counts and last evaluation (#576 §4.6). The four fields are
 * optional at the client boundary: during a rolling upgrade a replica of the previous release
 * answers the list with `AlertRuleSummary` items, which have none of them (review r1 #3); the
 * Rules room then shows the state as unavailable.
 */
export type AlertRuleListItem = Omit<AlertRuleSummary, 'links'> &
  Partial<
    Pick<
      S['AlertRuleListItem'],
      | 'state'
      | 'counts'
      | 'lastEvalAt'
      | 'lastEvalStatus'
      | 'dataStopped'
      | 'openOutside'
      | 'ownerTeam'
      | 'managedBy'
      | 'etag'
    >
  > & {
    /**
     * The rule's stored links and their distinct boards (#529), its links drifted and unlinked and
     * the reason of its first unlinked link (#579); a previous release sends no `boards` (and no
     * `ownerTeam`), and none of the link states.
     */
    readonly links: {
      readonly count: number;
      readonly boards?: number;
      readonly drifted?: number;
      readonly unlinked?: number;
      readonly reason?: RuleLinkReason;
    };
  };
/** Why a link is unlinked (T16 Table 4.17a). */
export type RuleLinkReason = 'boardDeleted' | 'panelRemoved' | 'refRemoved' | 'boardMissing';
export type RuleState = S['RuleState'];
export type ContactPointSummary = S['ContactPointSummary'];

/** One page of `GET /alerting/rules`: `nextCursor` null on the last page. */
export interface RulePage {
  readonly items: readonly AlertRuleListItem[];
  readonly nextCursor: string | null;
  /** `unlinked` and `drifted` (#579): absent from a previous release's answer. */
  readonly facets: {
    readonly linked: number;
    readonly standalone: number;
    readonly unlinked?: number;
    readonly drifted?: number;
  };
}

/** The filters of `listAlertRules`; each is sent only when given. */
export interface RuleListRequest {
  readonly q?: string;
  readonly link?: 'linked' | 'standalone' | 'unlinked' | 'drifted';
  /** A linked board's uid, an owner team and a folder uid (#529); each exact. */
  readonly board?: string;
  readonly team?: string;
  readonly folder?: string;
  /** Rule kinds and severities to keep (sent comma-separated); absent keeps every rule. */
  readonly kind?: readonly string[];
  readonly severity?: readonly string[];
  /** The rule states to keep (sent comma-separated); absent keeps every rule. */
  readonly state?: readonly RuleState[];
  readonly cursor?: string;
}

/** The fields of `GET /alerting/rule-filter-options` (#529). */
export type RuleOptionField = 'board' | 'team' | 'folder';

/** One filter option: a board `{uid, title, "‹folder› · ‹uid›"}`, a folder or a team. */
export interface RuleFilterOption {
  readonly value: string;
  readonly label: string;
  readonly detail?: string;
}

/** One page of filter options; `next` null on the last. */
export interface RuleFilterOptionPage {
  readonly items: readonly RuleFilterOption[];
  readonly next: string | null;
}

/** The organisation's contact points (`GET /alerting/contact-points`). */
export interface ContactPointPage {
  readonly items: readonly ContactPointSummary[];
  readonly truncated: boolean;
}

/** A rule draft the preview route plans (OpenAPI `AlertRulePreviewDraft`, #528 §3.6). */
export type PreviewDraft = Pick<
  AlertRuleSpec,
  'kind' | 'queries' | 'interval' | 'tenant' | 'vars' | 'varAll' | 'filters' | 'fanOut'
> & { readonly condition: { readonly ref: string } };

/** A rule's past notifications (`GET …/rules/{uid}/notifications`, #576): one row per alert sent. */
export type AlertNotificationPage = components['schemas']['AlertNotificationPage'];
export type AlertNotificationRow = components['schemas']['AlertNotification'];

/** The notification preview's request and answer (`POST …/alerting/preview`, #709 §3.4). */
export type AlertNotificationPreviewRequest =
  components['schemas']['AlertNotificationPreviewRequest'];
export type AlertNotificationPreview = components['schemas']['AlertNotificationPreview'];
export type PreviewTarget = components['schemas']['PreviewTarget'];
export type PreviewIntegration = components['schemas']['PreviewIntegration'];
export type PreviewPayload = components['schemas']['PreviewPayload'];
/** One integration: its contact point's uid and its own (uids repeat across contact points). */
export interface IntegrationRef {
  readonly contactPoint: string;
  readonly uid: string;
}

/**
 * One chunk of a backtest (#578 §3.3, `POST …/alerting/backtest`): the draft's condition ref read
 * over [from, to] on the rule's grid (a saved rule's `ruleUid` sets its evaluator's offset);
 * `pastMs` reads the grid shifted back by it (the change condition's lookback).
 */
export interface BacktestChunkRequest {
  readonly draft: PreviewDraft;
  readonly ownerTeam: string;
  readonly from: number;
  readonly to: number;
  readonly ruleUid?: string;
  readonly pastMs?: number;
}

/** A chunk's answer: no tick of the grid in the chunk, or the range frames on it. */
export type BacktestChunk = { readonly ticks: 0 } | RangeResult;

/** The backtest context request (#578 §3.3, `POST …/alerting/backtest/context`). */
export interface BacktestContextRequest {
  readonly ownerTeam: string;
  readonly title: string;
  readonly severity: string;
  readonly labels?: Readonly<Record<string, string>>;
  /** Every joined series' labels in order, then `{}` (the placeholder). */
  readonly series: readonly { readonly labels: Readonly<Record<string, string>> }[];
  readonly from: number;
  readonly to: number;
}

/** The routing groups of each series (the placeholder's last) and the incident history. */
export interface BacktestContext {
  readonly groups: readonly Group[];
  readonly seriesGroups: readonly (readonly number[])[];
  readonly policyVersion: number;
  readonly history: IncidentHistory;
}

/** What the preview route planned: the condition ref's text as a tick sends it, and its step. */
export type PreviewPlanned = RulePreviewPlanned;

/** The preview route's answer: the frames on the rule's step grid, the window and the plan. */
export type RulePreview = RulePreviewResult;

/** A save whose `If-Match` was stale (409): the rule as it is now and the spec that was sent. */
export class RuleConflictError extends ApiError {
  readonly current: AlertRule;
  readonly submitted: AlertRuleSpec | null;

  constructor(
    current: AlertRule,
    submitted: AlertRuleSpec | null,
    message = 'alert rule changed since it was read',
  ) {
    super('conflict', message);
    this.name = 'RuleConflictError';
    this.current = current;
    this.submitted = submitted;
  }
}

/**
 * A refused permission (403 `forbidden`, #530 §3.5): `permission` is the one refused (a detach
 * names both alternatives, `alert.rule.write|board.write`); `requestAccess` names whom to ask.
 */
export class ForbiddenError extends ApiError {
  readonly permission: string;
  readonly requestAccess: { readonly owner_team?: string; readonly board?: string };

  constructor(
    permission: string,
    requestAccess: { readonly owner_team?: string; readonly board?: string },
    message = 'forbidden',
  ) {
    super('forbidden', message);
    this.name = 'ForbiddenError';
    this.permission = permission;
    this.requestAccess = requestAccess;
  }
}

/**
 * A create or batch replayed with its Idempotency-Key whose stored rule the caller can no longer
 * read (403 `forbidden`, hint `reason: idempotency_replay_forbidden`, #527 §3.1): it was saved,
 * but no rule data comes back.
 */
export class ReplayForbiddenError extends ApiError {
  constructor(message = 'forbidden') {
    super('forbidden', message);
    this.name = 'ReplayForbiddenError';
  }
}

/**
 * A change of a rule managed from its source (409 `conflict`, hint `reason: managed`, T11-019):
 * no current rule comes with it and a retry cannot help.
 */
export class RuleManagedError extends ApiError {
  constructor(message = 'alert rule is managed from its source') {
    super('conflict', message);
    this.name = 'RuleManagedError';
  }
}

/**
 * An export over its limits (422 `too_broad`, #672 §3.3): `export.tooMany` (more than `max` rules,
 * `count` of them) or `export.tooLarge` (the YAML would exceed `max` bytes; `count` rules).
 */
export class ExportTooBroadError extends ApiError {
  constructor(
    readonly reason: 'export.tooMany' | 'export.tooLarge',
    readonly count: number,
    readonly max: number,
    message = 'the export is too broad',
  ) {
    super('tooBroad', message);
    this.name = 'ExportTooBroadError';
  }
}

/** What an import does with one document (#682 §3.5). */
export type RuleImportAction = 'create' | 'update' | 'unchanged' | 'restore' | 'refused';

/** Why an import refused a document (#682 §4.2), in the order the server checks them. */
export type RuleImportReason =
  | 'invalid'
  | 'reservedUid'
  | 'duplicateUid'
  | 'unknownFolder'
  | 'forbidden'
  | 'managed'
  | 'folderMove';

/**
 * One document of an import (`AlertRuleImportItem`, #682 §3.5): its 0-based index among the
 * non-empty documents and first line, the uid and title it carries, its action, and when refused
 * why; `boardMissing` are its links to no live board (saved unlinked). `version` is what a commit
 * wrote.
 */
export interface RuleImportItem {
  readonly index: number;
  readonly line: number;
  readonly uid?: string;
  readonly title?: string;
  readonly action: RuleImportAction;
  readonly reason?: RuleImportReason;
  readonly errors?: readonly { readonly pointer: string; readonly message_key: string }[];
  readonly forbidden?: {
    readonly permission: string;
    readonly ownerTeam?: string;
    readonly board?: string;
    readonly pointer?: string;
  };
  readonly boardMissing?: readonly { readonly board: string; readonly panel: string }[];
  readonly version?: number;
}

/**
 * An import's report (`AlertRuleImportReport`, #682 §3.5): a dry run's, or a commit's; the
 * `digest` a commit sends back; `committable` when nothing is refused.
 */
export interface RuleImportReport {
  readonly dryRun: boolean;
  readonly committable: boolean;
  readonly digest: string;
  readonly counts: {
    readonly create: number;
    readonly update: number;
    readonly unchanged: number;
    readonly restore: number;
    readonly refused: number;
  };
  readonly items: readonly RuleImportItem[];
}

/**
 * An import over its limits (#682 §3.5): `import.tooMany` (422 `too_broad`: `count` documents, at
 * most `max`) or `import.tooLarge` (413: the body is over `max` bytes; `count` 0).
 */
export class ImportTooBroadError extends ApiError {
  constructor(
    readonly reason: 'import.tooMany' | 'import.tooLarge',
    readonly count: number,
    readonly max: number,
    message = 'the import is too broad',
  ) {
    super('tooBroad', message);
    this.name = 'ImportTooBroadError';
  }
}

/** A commit whose rules changed since its dry run (409, hint `importChanged`): preview again. */
export class ImportChangedError extends ApiError {
  constructor(message = 'alert rule import changed since its dry run') {
    super('conflict', message);
    this.name = 'ImportChangedError';
  }
}

/** A commit of a report with a refused item (422 `import.refused`); nothing was written. */
export class ImportRefusedError extends ApiError {
  constructor(
    readonly report: RuleImportReport,
    message = 'alert rule import refused',
  ) {
    super('invalid', message);
    this.name = 'ImportRefusedError';
  }
}

/** A body that is not YAML (400 `import.yaml.syntax`): the 0-based document and the line. */
export class ImportSyntaxError extends ApiError {
  constructor(
    readonly document: number,
    readonly line: number,
    message = 'the file is not YAML',
  ) {
    super('invalid', message);
    this.name = 'ImportSyntaxError';
  }
}

/**
 * A detach's outcome (#530 §3.6): `saved` for a caller who may read the rule (200, the new head
 * and its ETag), `detached` for one who detached by board write alone (204, no rule).
 */
export type DetachOutcome =
  | {
      readonly kind: 'saved';
      readonly rule: AlertRule;
      readonly changed: boolean;
      readonly etag: string;
    }
  | { readonly kind: 'detached' };

/**
 * A link evaluated against its board head (`GET …/links/{board}/{panel}/drift`, #579, #674 §3.2)
 * with the rule's ETag (the response header, quotes stripped): the rule the drift was read from.
 */
export type LinkDrift = S['AlertRuleLinkDrift'] & { readonly etag: string };

/** What a re-sync's caller compared (#674 §3.1): the board head version and panel hash. */
export interface ResyncExpect {
  readonly boardVersion: number;
  readonly panelHash: string;
}

/**
 * The reason of a re-sync's 409 without a current rule (#674 §3.2): `unlinked` (the link's
 * board, panel or ref is gone) or `panelChanged` (the board moved since the drift read); null for
 * any other error.
 */
export function conflictReason(e: unknown): 'unlinked' | 'panelChanged' | null {
  if (!isApiError(e, 'conflict') || e instanceof RuleConflictError) return null;
  const r = e.detail.hint?.['reason'];
  return r === 'unlinked' || r === 'panelChanged' ? r : null;
}

/** A linked rule on a board (`AlertRuleOverlay`, T16-035, #526 §3.1). */
export type AlertRuleOverlay = S['AlertRuleOverlay'];
/** A rule's state on a board: paused, else its worst live state, else normal. */
export type OverlayRuleState = AlertRuleOverlay['state'];
export type AlertOverlaySpan = S['AlertOverlaySpan'];
export type AlertOverlayStep = S['AlertOverlayStep'];
export type AlertOverlayMark = S['AlertOverlayMark'];
export type AlertOverlayPanel = S['AlertOverlayPanel'];

/**
 * `GET /alerting/boards/{uid}/overlays` (#526 §3.1) with the response's weak ETag (null without
 * one): the tag is sent back as `If-None-Match`, and a 304 answers the same object.
 */
export interface BoardAlertOverlays {
  readonly board: string;
  readonly from: number;
  readonly to: number;
  readonly rules: readonly AlertRuleOverlay[];
  readonly etag: string | null;
}

/**
 * `GET /alerting/explore/overlays` (#647 §3.1) with the response's weak ETag (null without one):
 * every readable rule of the tenant one of whose refs hashes as the Explore query, each with the
 * synthetic panel `explore` naming the matched refs; a 304 answers the same object.
 */
export interface ExploreAlertOverlays {
  readonly tenant: string;
  readonly from: number;
  readonly to: number;
  readonly rules: readonly AlertRuleOverlay[];
  readonly etag: string | null;
}

/** Contact points (#763 §3.2). `ContactPointBody` holds typed secrets: never cached or logged. */
export type ContactPoint = S['ContactPoint'];
export type ContactPointBody = S['ContactPointWrite'];
export type ContactPointSaveResult = S['ContactPointSaveResult'];
export type ContactPointUsedBy = S['ContactPointUsedBy'];
export type ContactPointTestResult = S['ContactPointTestResult'];
export type AlertingStatus = S['AlertingStatus'];
/** A role as the routes name it (#764 part B). */
export type ContactPointRole = S['ContactPointRole'];

export type ContactUsedByReason = S['ContactPointUsedByRefusal']['error']['code'];

/** A save or delete against a stale ETag; `current` is the contact point as it is now. */
export class ContactConflictError extends ApiError {
  readonly current: ContactPoint;

  constructor(current: ContactPoint) {
    super('conflict', 'contact point changed since it was read');
    this.name = 'ContactConflictError';
    this.current = current;
  }
}

/** The alert events (#792). */
export type AlertEvent = S['AlertEvent'];
export type EventEndedBy = NonNullable<AlertEvent['endedBy']>;
export type EventState = 'firing' | 'resolved' | 'interrupted' | 'nodata' | 'error';

/** A page of events with the answer's weak ETag; a 304 answers the same object. */
export interface AlertEventPage extends Readonly<S['AlertEventPage']> {
  readonly etag: string | null;
}

/** What names one event: its rule, its instance's opaque id and a time inside it. */
export interface AlertEventRef {
  readonly rule: string;
  readonly instance: string;
  readonly at: number;
}

/** One event with what its page shows, and the answer's weak ETag. */
export interface AlertEventDetail extends Readonly<S['AlertEventDetail']> {
  readonly etag: string | null;
}

/** A page of the messages about an event, newest first. */
export interface AlertEventMessages {
  readonly items: readonly S['AlertNotification'][];
  readonly nextCursor?: string;
  readonly toldBefore?: S['AlertNotificationPage']['toldBefore'];
}

export interface AlertEventQuery {
  readonly from: number;
  /** Absent: now. */
  readonly to?: number;
  readonly state?: readonly EventState[];
  readonly severity?: readonly string[];
  readonly rule?: readonly string[];
  /** `name=value` or `name!=value`. */
  readonly labels?: readonly string[];
  readonly q?: string;
  /** The fingerprint that a message gives its alert; with one `rule`. */
  readonly fp?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

/** The notification policy and where alerts go (#764 §3). */
export type NotificationPolicy = S['NotificationPolicy'];
export type PolicyTree = S['PolicyTree'];
export type PolicyRoute = S['PolicyRoute'];
export type PolicySaveResult = S['NotificationPolicySaveResult'];
export type RoutingDestinationsRequest = S['RoutingDestinationsRequest'];
export type RoutingDestinations = S['RoutingDestinations'];
export type RuleDestination = S['RuleDestination'];
export type Destination = S['Destination'];
export type RoutingSimulateRequest = S['RoutingSimulateRequest'];
export type RoutingSimulation = S['RoutingSimulation'];
/** A YAML file as the policy it would be, and what that changes. */
export type PolicyImport = S['NotificationPolicyImport'];

/** A policy save against a stale ETag; `current` is the policy as it is now. */
export class PolicyConflictError extends ApiError {
  readonly current: NotificationPolicy;

  constructor(current: NotificationPolicy) {
    super('conflict', 'the notification policy changed since it was read');
    this.name = 'PolicyConflictError';
    this.current = current;
  }
}

/** A delete refused for what uses the contact point (403, 409 or 428), with the current answer. */
export class ContactUsedByError extends ApiError {
  readonly reason: ContactUsedByReason;
  readonly usedBy: ContactPointUsedBy;

  constructor(reason: ContactUsedByReason, usedBy: ContactPointUsedBy) {
    super(reason === 'org_wide_required' ? 'forbidden' : 'conflict', reason);
    this.name = 'ContactUsedByError';
    this.reason = reason;
    this.usedBy = usedBy;
  }
}

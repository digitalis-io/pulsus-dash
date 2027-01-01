import type {
  InstantResult,
  LogsResult,
  PromMetadata,
  PromSeriesSet,
  PromValues,
  RangeResult,
  VolumeResult,
} from '../data/decode';
import type {
  AlertEventDetail,
  AlertEventMessages,
  AlertEventPage,
  AlertEventQuery,
  AlertEventRef,
  AlertRule,
  AlertRulePin,
  CreatedAlertRule,
  DetachOutcome,
  LinkDrift,
  ResyncExpect,
  AnnotationList,
  BacktestChunk,
  BacktestChunkRequest,
  AlertNotificationPage,
  AlertNotificationPreview,
  AlertNotificationPreviewRequest,
  BacktestContext,
  BacktestContextRequest,
  BoardAlertOverlays,
  ExploreAlertOverlays,
  AlertingStatus,
  ContactPoint,
  ContactPointBody,
  ContactPointPage,
  ContactPointRole,
  ContactPointSaveResult,
  ContactPointTestResult,
  ContactPointUsedBy,
  NotificationPolicy,
  PolicyImport,
  PolicySaveResult,
  PolicyTree,
  RoutingDestinations,
  RoutingDestinationsRequest,
  RoutingSimulateRequest,
  RoutingSimulation,
  PreviewDraft,
  RuleImportReport,
  RuleListRequest,
  RuleFilterOptionPage,
  RuleOptionField,
  RulePage,
  RulePreview,
  Board,
  BoardPage,
  BoardSpec,
  BoardTree,
  DataSourceStatus,
  Folder,
  FolderChange,
  FolderDeleted,
  InstantRequest,
  LogMatchRequest,
  LogsRequest,
  PatternsRequest,
  PatternsResult,
  PromMatchRequest,
  RangeRequest,
  RefPage,
  SaveResult,
  Session,
  VariableValues,
  VariableValuesRequest,
  VolumeRequest,
} from './types';
import type { AuditApi } from './audit';
import type { TokensApi } from './tokens';
import type { LogFieldsApi } from './logFields';
import type { PromBrowseApi } from './promBrowse';
import type { TracesApi } from './traces';
import type { UsersApi } from './users';
import type { SilencesApi } from './silences';
import type { BoardHistoryApi } from './boardHistory';
import type { SavedQueriesApi } from './savedQueries';
import type { AlertRuleSpec } from '../alerts/spec';

/**
 * The API seam. Boards belong to the organisation: `tenant` is checked against the session's
 * tenants (unknown → `ApiError('notFound')`) and otherwise only selects the data source of the
 * queries.
 */
export interface Api {
  getSession(signal?: AbortSignal): Promise<Session>;
  /**
   * The organisation's boards, most recently updated first, at most 1 000 (T24-021): `f.q` (sent
   * only when non-empty) matches a title or equals a tag, `f.tag` equals a tag; both must hold.
   */
  listBoards(
    tenant: string,
    signal?: AbortSignal,
    f?: { readonly q?: string; readonly tag?: string },
  ): Promise<BoardPage>;
  /** Unknown board → `ApiError('notFound')`. */
  getBoard(tenant: string, uid: string, signal?: AbortSignal): Promise<Board>;
  /** An invalid spec → `ApiError('invalid')` with `fields`; an unknown `folder` too, at `/folder`. */
  createBoard(tenant: string, spec: BoardSpec, folder?: string): Promise<Board>;
  /**
   * `notFound`, `invalid`, or `BoardConflictError` when `etag` is not the head's. `message`: the note of whoever
   * saves, in the board's history.
   */
  saveBoard(
    tenant: string,
    uid: string,
    etag: string,
    spec: BoardSpec,
    message?: string,
  ): Promise<SaveResult>;
  /** `notFound`, or `BoardConflictError` when `etag` is not the head's. */
  deleteBoard(tenant: string, uid: string, etag: string): Promise<void>;
  /**
   * The folder tree (#877; `docs/server/boards-api.md`): every folder, and each board with its folder.
   * A refused change is `ApiError('invalid')` with the field error, and the title that clashes as
   * `detail.hint.title`; an unknown folder or board is `notFound`. A move from Shared to Personal by
   * which others lose something is `conflict` until it is sent with `confirm` (#879), with
   * `detail.hint.reason` `confirm` and the counts `boards`, `links` and `filed` beside it. One from a private
   * Personal to Shared is `conflict` until `shares` is the number of boards everyone will see, with
   * `detail.hint.reason` `share` and that number as `boards` (IA-029).
   */
  getBoardTree(tenant: string, signal?: AbortSignal): Promise<BoardTree>;
  /** `uid`: of the caller's choice; `conflict` with the hint `uid_taken` when it is in use. */
  createFolder(tenant: string, title: string, parent: string, uid?: string): Promise<Folder>;
  updateFolder(tenant: string, uid: string, change: FolderChange): Promise<Folder>;
  /** Its boards and folders move to its parent; no board is deleted. */
  deleteFolder(tenant: string, uid: string): Promise<FolderDeleted>;
  /** The board's version, etag and link stay. */
  moveBoard(
    tenant: string,
    uid: string,
    folder: string,
    confirm?: boolean,
    shares?: number,
  ): Promise<void>;
  /**
   * One request to the server as it is, held and named as every other (#60). For the importer (#888), whose
   * rules also run on the command line, without this client (`import/run.ts`). `ms`: the most it may take once sent.
   */
  raw(request: Request, ms?: number): Promise<Response>;
  /** Starred boards of the principal, in the server's order (title, then uid). */
  listStarred(tenant: string, signal?: AbortSignal): Promise<RefPage>;
  /** Star: unknown or deleted board → `notFound`. Unstar: idempotent, never `notFound`. */
  setStarred(tenant: string, uid: string, starred: boolean): Promise<void>;
  /** The principal's `limit` (default `RECENT_LIMIT`) most recently opened boards, newest first. */
  listRecent(tenant: string, signal?: AbortSignal, limit?: number): Promise<RefPage>;
  /**
   * Records that the principal opened `uid` at `at` (integer ms since the Unix epoch; the greater
   * of the stored and the new time wins). Unknown or deleted → `notFound`. Abort is rethrown.
   */
  recordView(tenant: string, uid: string, at: number, signal?: AbortSignal): Promise<void>;
  /**
   * The organisation's annotations overlapping the window, newest first, at most 500 (plan #64 Part
   * C §3.5). `tenant` is checked as `listBoards`; the route is org-scoped (D12).
   */
  listAnnotations(
    tenant: string,
    w: { fromMs: number; toMs: number },
    signal?: AbortSignal,
  ): Promise<AnnotationList>;
  /**
   * Ends the session here, or with `everywhere` on every device. The page is left next. `'others'`: the
   * browser's session is somebody else's by now, and was left alone.
   */
  signOut(everywhere?: boolean): Promise<'out' | 'others'>;
  /** The users, for administrators (#60); loaded with their page. While sign-in is off each call is refused. */
  users(): Promise<UsersApi>;
  /** Service accounts and access tokens (#60), loaded with their pages; refused as `users`. */
  tokens(): Promise<TokensApi>;
  /** Silences, loaded with the pages that have them. */
  silences(): Promise<SilencesApi>;
  /** Saved queries, loaded when a query page first needs them. */
  savedQueries(): Promise<SavedQueriesApi>;
  /** The history of boards, loaded with its pages. */
  boardHistory(): Promise<BoardHistoryApi>;
  /** The audit log, for administrators (#992); loaded with its page. */
  audit(): Promise<AuditApi>;
  /** A PromQL range query on the BFF's grid (plan #62 §4.5). */
  queryRange(tenant: string, req: RangeRequest, signal?: AbortSignal): Promise<RangeResult>;
  /** A PromQL instant query. */
  queryInstant(tenant: string, req: InstantRequest, signal?: AbortSignal): Promise<InstantResult>;
  /** One page of a LogQL log query, or the frames of a LogQL metric query (plan #65 Part B §4.4). */
  queryLogs(tenant: string, req: LogsRequest, signal?: AbortSignal): Promise<LogsResult>;
  /** Log volume by level on the BFF's grid. */
  queryVolume(tenant: string, req: VolumeRequest, signal?: AbortSignal): Promise<VolumeResult>;
  /** The log patterns of a window and their status against a baseline (T26-041, T26-042). */
  queryPatterns(
    tenant: string,
    req: PatternsRequest,
    signal?: AbortSignal,
  ): Promise<PatternsResult>;
  /** The fields of log lines and their values (T07-033); loaded with the log page. */
  logFields(): Promise<LogFieldsApi>;
  /** The lists of the PromQL page (T07-036, T07-037); loaded with it. */
  promBrowse(): Promise<PromBrowseApi>;
  /** Traces (SRF-040 to 048); loaded with their pages. */
  traces(): Promise<TracesApi>;
  /** The data-source check of the tenant's binding (T06-025). */
  checkDataSource(tenant: string, signal?: AbortSignal): Promise<DataSourceStatus>;
  /** Label names (`GET /prom/labels`). Unknown tenant → `ApiError('notFound')`; errors as `queryRange`. */
  promLabels(tenant: string, req: PromMatchRequest, signal?: AbortSignal): Promise<PromValues>;
  /** The values of label `name` (`GET /prom/label/{name}/values`). */
  promLabelValues(
    tenant: string,
    name: string,
    req: PromMatchRequest,
    signal?: AbortSignal,
  ): Promise<PromValues>;
  /** The label sets matching at least one selector (`GET /prom/series`). */
  promSeries(
    tenant: string,
    req: PromMatchRequest & { readonly match: readonly [string, ...string[]] },
    signal?: AbortSignal,
  ): Promise<PromSeriesSet>;
  /** Log label names (`GET /logs/labels`). Unknown tenant → `ApiError('notFound')`; errors as `promLabels`. */
  logLabels(tenant: string, req: LogMatchRequest, signal?: AbortSignal): Promise<PromValues>;
  /** The values of log label `name` (`GET /logs/label/{name}/values`). */
  logLabelValues(
    tenant: string,
    name: string,
    req: LogMatchRequest,
    signal?: AbortSignal,
  ): Promise<PromValues>;
  /** A board variable's values (`POST /variables/values`, plan #289 §3.5); errors as `queryRange`. */
  variableValues(
    tenant: string,
    req: VariableValuesRequest,
    signal?: AbortSignal,
  ): Promise<VariableValues>;
  /** Metric metadata (`GET /prom/metadata`). */
  promMetadata(
    tenant: string,
    req: { readonly metric?: string; readonly limit?: number },
    signal?: AbortSignal,
  ): Promise<PromMetadata>;
  /**
   * The organisation's alert rules, newest head first (#528 §3.1; the routes of
   * `docs/server/alert-rules-api.md`). Rule routes are org-scoped: no tenant.
   */
  listAlertRules(req: RuleListRequest, signal?: AbortSignal): Promise<RulePage>;
  /**
   * Every readable rule matching the list's filters as one canonical YAML stream (#672 §3.4,
   * ALR-103): `GET …/alerting/rules/export`. Over 500 rules or 16 MiB → `ExportTooBroadError`;
   * other errors as `listAlertRules`.
   */
  exportAlertRules(
    req: Omit<RuleListRequest, 'limit' | 'cursor'>,
    signal?: AbortSignal,
  ): Promise<string>;
  /**
   * Imports a YAML stream of rules (#682 §3.6, ALR-103): `POST …/alerting/rules/import`. A dry run
   * reports what a commit would do and its digest; a commit sends the digest back and writes all
   * or none. 409 → `ImportChangedError`, 422 refused → `ImportRefusedError`, 422 too many or 413
   * → `ImportTooBroadError`, 400 syntax → `ImportSyntaxError`; others as `listAlertRules`.
   */
  importAlertRules(
    yaml: string,
    opts: { readonly dryRun: true } | { readonly dryRun: false; readonly digest: string },
    signal?: AbortSignal,
  ): Promise<RuleImportReport>;
  /**
   * A page of the boards, teams or folders of the rules the caller can read whose label or value
   * contains `q` (ASCII case-insensitive; '' all), after `cursor` (null: the first page) (#529).
   */
  ruleFilterOptions(
    field: RuleOptionField,
    q: string,
    cursor: string | null,
    signal?: AbortSignal,
  ): Promise<RuleFilterOptionPage>;
  /** Unknown rule → `ApiError('notFound')`. */
  getAlertRule(uid: string, signal?: AbortSignal): Promise<AlertRule>;
  /**
   * 400 → `invalid` with spec-relative `fields`; 403 → `scopeDenied`. With `idempotencyKey` (sent
   * as `Idempotency-Key`, #629) a repeat with the same spec answers the rule the key created; the
   * key sent with another spec → `conflict` with hint `reason` `idempotency_key_reused`. A repeat's
   * answer is the first create's, verbatim, marked `replayed`. `opts.paused` creates the rule
   * paused in the same write (`?paused=true`, #627); the key's request hash binds the flag.
   */
  createAlertRule(
    spec: AlertRuleSpec,
    idempotencyKey?: string,
    opts?: { readonly paused?: true },
  ): Promise<CreatedAlertRule>;
  /**
   * Creates 1 to 8 rules in one request, all or none (#527 §3.1, `POST …/rules/batch`): the
   * created rules in request order. The Idempotency-Key is kept with the answer, so a repeat
   * answers the same rules (`replayed`); a stored rule the caller can no longer read is a
   * `ReplayForbiddenError`.
   */
  createAlertRules(
    specs: readonly AlertRuleSpec[],
    idempotencyKey: string,
  ): Promise<readonly CreatedAlertRule[]>;
  /** As create; a stale `etag` → `RuleConflictError`. */
  saveAlertRule(
    uid: string,
    etag: string,
    spec: AlertRuleSpec,
  ): Promise<{ readonly rule: AlertRule; readonly changed: boolean }>;
  deleteAlertRule(uid: string, etag: string): Promise<void>;
  /**
   * Detaches the rule from one board panel (`DELETE …/rules/{uid}/links/{board}/{panel}`, #530):
   * `etag` null sends no If-Match (a board editor who cannot read the rule). A stale `etag` →
   * `RuleConflictError`; a rule managed from its source → `RuleManagedError`; 403 →
   * `ForbiddenError`; an unknown rule or link → `ApiError('notFound')`.
   */
  detachAlertRuleLink(
    uid: string,
    etag: string | null,
    board: string,
    panel: string,
  ): Promise<DetachOutcome>;
  /**
   * The link of the rule to one board panel against the board head (`GET …/links/{board}/{panel}/
   * drift`, #579, #674 §3.2), with the rule's ETag. An unknown or unreadable rule, or a link not on
   * its head → `ApiError('notFound')`; no `board.read` → `ForbiddenError`.
   */
  getAlertRuleLinkDrift(
    uid: string,
    board: string,
    panel: string,
    signal?: AbortSignal,
  ): Promise<LinkDrift>;
  /**
   * Re-syncs the link from the board head (`POST …/links/{board}/{panel}/resync`, #674 §3.1) with
   * `If-Match: etag` and the `expect` the caller compared. A stale `etag` → `RuleConflictError`;
   * the link unlinked or the board moved → `ApiError('conflict')` whose `conflictReason` is
   * `unlinked` or `panelChanged`; managed → `RuleManagedError`; other errors as the rule routes.
   */
  resyncAlertRuleLink(
    uid: string,
    etag: string,
    board: string,
    panel: string,
    expect: ResyncExpect,
  ): Promise<{ readonly rule: AlertRule; readonly changed: boolean }>;
  /**
   * Pauses the rule (`POST …/rules/{uid}/pause`, #616) with `If-Match: etag`: no new version, the
   * ETag moves. Errors as `saveAlertRule` (409 → `RuleConflictError`, managed →
   * `RuleManagedError`).
   */
  pauseAlertRule(
    uid: string,
    etag: string,
  ): Promise<{ readonly rule: AlertRule; readonly changed: boolean }>;
  /** Resumes a paused rule (`POST …/rules/{uid}/resume`, #616); as `pauseAlertRule`. */
  resumeAlertRule(
    uid: string,
    etag: string,
  ): Promise<{ readonly rule: AlertRule; readonly changed: boolean }>;
  /**
   * Pins the rule to a board (`POST …/rules/{uid}/links`, #579) with `If-Match: etag`: to an
   * existing panel with refs, or to a new chart the server adds. 400 → `ApiError('invalid')` with
   * the `rule.pin.*` fields; 403 → `ForbiddenError`; 409 as save.
   */
  pinAlertRuleLink(
    uid: string,
    etag: string,
    pin: AlertRulePin,
  ): Promise<{ readonly rule: AlertRule; readonly changed: boolean }>;
  /**
   * The notification policy (#764 §3): the head and the version alerts follow now. These routes'
   * errors: 400 and 413 `invalid`, with fields under `/policy` for a draft; a stale save →
   * `PolicyConflictError`; a save stores the tree as written.
   */
  getPolicy(signal?: AbortSignal): Promise<NotificationPolicy>;
  savePolicy(etag: string, tree: PolicyTree): Promise<PolicySaveResult>;
  /**
   * What a YAML file would make of the policy: a dry run, which writes nothing. A file that does not
   * convert is `invalid`, its fields with their lines.
   */
  importPolicy(yaml: string, signal?: AbortSignal): Promise<PolicyImport>;
  /** The policy stored, as YAML. */
  exportPolicy(): Promise<string>;
  /** Where the rules' alerts go, and with a draft policy which rules it moves. */
  routingDestinations(
    req: RoutingDestinationsRequest,
    signal?: AbortSignal,
  ): Promise<RoutingDestinations>;
  /** Routes one alert's labels as the dispatcher would. */
  simulateRouting(req: RoutingSimulateRequest, signal?: AbortSignal): Promise<RoutingSimulation>;
  /** The organisation's contact points (at most 1 000; `truncated` past them). */
  listContactPoints(signal?: AbortSignal): Promise<ContactPointPage>;
  /**
   * One contact point (#763 §3.2). These routes' errors: 400, 413 and 422 `invalid` (the 422 with
   * its fields), 403 `forbidden`, 404 `notFound`, 409 `conflict`, 500 `internal`, 503
   * `unavailable`, each with the server's `detail.hint`; no answer `network`.
   */
  getContactPoint(uid: string, signal?: AbortSignal): Promise<ContactPoint>;
  createContactPoint(body: ContactPointBody): Promise<ContactPoint>;
  /** Saves over the version `etag`; a stale one → `ContactConflictError`. */
  saveContactPoint(
    uid: string,
    etag: string,
    body: ContactPointBody,
  ): Promise<ContactPointSaveResult>;
  /**
   * Deletes the contact point; one that routes use needs `confirm`, the digest of its used-by
   * answer, else `ContactUsedByError`.
   */
  deleteContactPoint(uid: string, etag: string, confirm?: string): Promise<void>;
  /** What uses the contact point now; with `delete`, what a delete of it goes by (#771). */
  contactPointUsedBy(
    uid: string,
    signal?: AbortSignal,
    purpose?: 'delete',
  ): Promise<ContactPointUsedBy>;
  /**
   * Moves a role to the contact point from `from`, the holder shown. Another holds it: `conflict`
   * with `hint.reason` `holder_changed` and `hint.holder`, its uid and name, or null.
   */
  moveRole(uid: string, role: ContactPointRole, from: string): Promise<ContactPointSaveResult>;
  /** Sends a test message through one saved integration (ALR-061). */
  testIntegration(
    uid: string,
    integration: string,
    signal?: AbortSignal,
  ): Promise<ContactPointTestResult>;
  alertingStatus(signal?: AbortSignal): Promise<AlertingStatus>;
  /** The draft's condition ref planned as a tick and run over the window (#528 §3.6). */
  previewAlertRule(
    body: { readonly draft: PreviewDraft; readonly from: number; readonly to: number },
    signal?: AbortSignal,
  ): Promise<RulePreview>;
  /**
   * One backtest chunk (#578 §3.3): `{ticks: 0}` when the chunk holds no tick of the rule's grid
   * (the `X-Pulsus-Ticks: 0` answer), else the range frames, DSF or JSON as `queryRange`. Errors as
   * the rule routes' (429 `busy` with `detail.hint.retryAfter`).
   */
  backtestChunk(body: BacktestChunkRequest, signal?: AbortSignal): Promise<BacktestChunk>;
  /** The backtest's routing groups and incident history (#578 §3.3); errors as the rule routes'. */
  backtestContext(body: BacktestContextRequest, signal?: AbortSignal): Promise<BacktestContext>;
  /**
   * What a firing would send (`POST …/alerting/preview`, #709 §3.4): errors as the rule routes'; a
   * 404 keeps its `hint` (`notification_expired`, `contact_point_deleted`) in `detail.hint`.
   */
  previewNotification(
    req: AlertNotificationPreviewRequest,
    signal?: AbortSignal,
  ): Promise<AlertNotificationPreview>;
  /** A rule's past notifications in [from, to), newest first (`GET …/rules/{uid}/notifications`). */
  listAlertNotifications(
    uid: string,
    q: { readonly from: number; readonly to: number; readonly limit?: number },
    signal?: AbortSignal,
  ): Promise<AlertNotificationPage>;
  /**
   * A page of the alert events of a range (#792 §3.3): `prior`, the last answer to the same
   * question, sends its ETag, and a 304 resolves to `prior` itself. 400 `invalid`, 403 `forbidden`,
   * 503 `unavailable`; an abort is re-thrown.
   */
  listAlertEvents(
    q: AlertEventQuery,
    prior?: AlertEventPage,
    signal?: AbortSignal,
  ): Promise<AlertEventPage>;
  /**
   * One alert event (#792 §3.4), `prior` as above. 404 `notFound`: `detail.hint.reason`
   * `history.event.outOfRetention` with `oldest` when its time lies before the kept history.
   */
  getAlertEvent(
    ref: AlertEventRef,
    prior?: AlertEventDetail,
    signal?: AbortSignal,
  ): Promise<AlertEventDetail>;
  /**
   * A page of the messages about an event, newest first. `unavailable` too for an answer that is not for
   * the event: a replica of an older release answers for the instance's last day.
   */
  listAlertEventMessages(
    ref: AlertEventRef,
    page: { readonly limit: number; readonly cursor?: string },
    signal?: AbortSignal,
  ): Promise<AlertEventMessages>;
  /** What the event's rule queried, over [from, to): as `previewAlertRule` answers. */
  getAlertEventSeries(
    ref: AlertEventRef,
    w: { readonly from: number; readonly to: number },
    signal?: AbortSignal,
  ): Promise<RulePreview>;
  /**
   * Acknowledges the run that began at `since`, or takes that back. 409 `conflict` when the alert is in
   * another run, or in none, by now.
   */
  setAlertAck(
    ref: Pick<AlertEventRef, 'rule' | 'instance'>,
    since: number,
    acked: boolean,
  ): Promise<void>;
  /**
   * The board's alert overlays in the window (#526 §3.1, T16-035): `prior`, the last answer of
   * the same window, sends its ETag as `If-None-Match`, and a 304 resolves to `prior` itself.
   * 400 `invalid`, 404 `notFound`, 503 `unavailable`; an abort is re-thrown.
   */
  getBoardAlertOverlays(
    uid: string,
    w: { readonly fromMs: number; readonly toMs: number },
    prior?: BoardAlertOverlays,
    signal?: AbortSignal,
  ): Promise<BoardAlertOverlays>;
  /**
   * The alert overlays of an Explore query (#647 §3.1, T16-035): `hashes` (the query hashed under
   * each ref A–D, `exploreHashes`) go as repeated `hash`; `prior`, the last answer of the same key,
   * sends its ETag as `If-None-Match`, and a 304 resolves to `prior` itself. 400 `invalid`, 404
   * `notFound` (an unknown tenant), 503 `unavailable`; an abort is re-thrown.
   */
  getExploreAlertOverlays(
    tenant: string,
    hashes: readonly string[],
    w: { readonly fromMs: number; readonly toMs: number },
    prior?: ExploreAlertOverlays,
    signal?: AbortSignal,
  ): Promise<ExploreAlertOverlays>;
}

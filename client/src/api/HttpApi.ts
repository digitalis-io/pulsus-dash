/**
 * The BFF client (ADR-0014 §1, ADR-0015): `openapi-fetch` over the types generated from
 * `api/openapi.yaml`. The session comes from `GET /api/dash/v1/bootstrap`; boards from the boards
 * API (`docs/server/boards-api.md`, plan #61 Part B §3.3); Starred and Recent from the `/me/…`
 * routes (Part C §3.2). Board panels and Explore use the same query routes (plan #64). PromQL and
 * LogQL query responses are decoded at the one seam, `data/decode.ts` (log lines and volumes by
 * `http/logs.ts`, loaded with the first such request); failures map to `ApiError`
 * kinds (plan #62 §4.5, plan #65 Part B §4.4).
 */
import createClient, { type Client } from 'openapi-fetch';
import { RECENT_LIMIT } from '../boards/queries';
import { isWidgetKind } from '../widgets/kinds';
import type { Api } from './Api';
import type { AuditApi } from './audit';
import type { TokensApi } from './tokens';
import type { LogFieldsApi } from './logFields';
import type { PromBrowseApi } from './promBrowse';
import type { TracesApi } from './traces';
import type { UsersApi } from './users';
import type { SilencesApi } from './silences';
import type { BoardHistoryApi } from './boardHistory';
import type { SavedQueriesApi } from './savedQueries';
import type { components, paths } from './gen/schema';
import {
  DecodeError,
  decodeInstant,
  decodeRulePreview,
  decodeLogqlPlanned,
  decodeMetadata,
  decodeRange,
  decodeSeriesSet,
  decodeValues,
  type InstantResult,
  type LogsResult,
  type PromMetadata,
  type PromSeriesSet,
  type PromValues,
  type RangeResult,
  type ScopeStamp,
  type VolumeResult,
} from '../data/decode';
import {
  ApiError,
  BoardConflictError,
  ForbiddenError,
  RuleConflictError,
  ReplayForbiddenError,
  RuleManagedError,
  ExportTooBroadError,
  ImportChangedError,
  ImportRefusedError,
  ImportSyntaxError,
  ImportTooBroadError,
  type AlertRulePin,
  type Board,
  type AnnotationList,
  type BoardPage,
  type BoardRef,
  type RefPage,
  type BoardSpec,
  type BoardTree,
  type Folder,
  type FolderChange,
  type FolderDeleted,
  ROOT_FOLDER,
  type DataSourceStatus,
  type InstantRequest,
  type LabelFilter,
  type LogMatchRequest,
  type LogsRequest,
  type PanelSpec,
  type PromMatchRequest,
  type RangeRequest,
  type SaveResult,
  type Session,
  type PatternsRequest,
  type PatternsResult,
  type VolumeRequest,
  type VariableValues,
  type VariableValuesRequest,
} from './types';
import type {
  AlertEventDetail,
  AlertEventMessages,
  AlertEventPage,
  AlertEventQuery,
  AlertEventRef,
  AlertNotificationPage,
  AlertNotificationPreview,
  AlertNotificationPreviewRequest,
  AlertRule,
  BacktestChunk,
  BacktestChunkRequest,
  BacktestContext,
  BacktestContextRequest,
  CreatedAlertRule,
  DetachOutcome,
  LinkDrift,
  ResyncExpect,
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
} from './types';
import type { AlertRuleSpec } from '../alerts/spec';
import { errorFromRow, rangeFromDecoded } from '../data/dsfRange';
import { HttpContacts } from './http/contacts';
import { eventMessages, eventSeries, getEvent, listEvents, setAck } from './http/events';
import { wantLogDecoder } from './http/logDecoder';
import { HttpRouting } from './http/routing';
import { messageOf, queryError } from './queryError';
import { refusal, USER_HEADER, type SessionGate } from './sessionGate';
import {
  DSF_ACCEPT,
  DSF_TYPE,
  DecodeFailed,
  EngineDeclined,
  decodeStats,
  rangeDecoder,
  type DeclineReason,
  type DecodedRange,
  type RangeDecoder,
} from './rangeDecoder';

type Bootstrap = components['schemas']['Bootstrap'];
type ErrorEnvelope = components['schemas']['ErrorEnvelope'];
/** The range route (`rum:wire_invalid`'s route). */
const RANGE_ROUTE = '/api/dash/v1/query/promql/range';
/** The backtest route (#578): range frames of one chunk, or `{ticks: 0}`. */
const BACKTEST_ROUTE = '/api/dash/v1/alerting/backtest';

/**
 * A malformed or invalid DSF body (T04-010; plan #68 D2 §4.1): `internal`, never retried, and the
 * RUM event `rum:wire_invalid` as a User Timing mark (no RUM transport exists yet).
 */
function wireInvalid(message: string, route: string = RANGE_ROUTE): ApiError {
  try {
    performance.mark('rum:wire_invalid', { detail: { route, message } });
  } catch {
    // The User Timing API is optional.
  }
  return new ApiError('internal', message);
}

/**
 * #609: a DSF body the engine declined, about to be sent again as JSON: the User Timing mark
 * `rum:dsf_declined` `{route, reason}` (every build; the probe's `decodes().retriedBy` counts the
 * same retries in fault builds).
 */
function dsfDeclined(reason: DeclineReason, route: string = RANGE_ROUTE): void {
  try {
    performance.mark('rum:dsf_declined', { detail: { route, reason } });
  } catch {
    // The User Timing API is optional.
  }
}
type WireBoard = components['schemas']['Board'];
type WireSummary = components['schemas']['BoardSummary'];
type WireConflict = components['schemas']['BoardConflict'];
type WireRef = components['schemas']['BoardRef'];

/** An abort from fetch: a DOMException, which is not an Error subclass in every runtime. */
function isAbort(e: unknown): boolean {
  return typeof e === 'object' && e !== null && 'name' in e && e.name === 'AbortError';
}

/** The bootstrap's HTTP/2 caps when within the config's bounds (6–64, 1 to one less). */
function toHttp2Limits(l: Bootstrap['http2_limits']): Session['http2Limits'] {
  if (l === undefined) return undefined;
  const { in_flight: n, low_in_flight: low } = l;
  const ok =
    Number.isInteger(n) && Number.isInteger(low) && n >= 6 && n <= 64 && low >= 1 && low < n;
  return ok ? { inFlight: n, lowInFlight: low } : undefined;
}

function toSession(b: Bootstrap): Session {
  const http2Limits = toHttp2Limits(b.http2_limits);
  return {
    user: {
      id: b.principal.id,
      name: b.principal.name,
      email: b.principal.email,
      role: b.principal.role,
    },
    org: { name: b.org.name },
    tenants: b.tenants.map((t) => ({
      slug: t.slug,
      name: t.name,
      dataSource: { state: 'notChecked' },
      // An old BFF sends neither (#304 §A.2): the range store then learns the scope from responses.
      ...(typeof t.scope_epoch === 'string' ? { scopeEpoch: t.scope_epoch } : {}),
      ...(typeof t.scope_seq === 'number' ? { scopeSeq: t.scope_seq } : {}),
    })),
    defaultTenant: b.default_tenant,
    server: { version: b.server.version, commit: b.server.commit },
    canSignOut: b.can_sign_out,
    ...(b.permissions === undefined ? {} : { permissions: b.permissions }),
    ...(http2Limits === undefined ? {} : { http2Limits }),
  };
}

/** The summary members a board and a list row share. */
const personalOf = (b: { personal?: boolean }): { personal?: true } =>
  b.personal === true ? { personal: true } : {};

function toSummary(
  b: Pick<WireSummary, 'uid' | 'title' | 'version' | 'updated_at' | 'updated_by' | 'personal'>,
) {
  return {
    uid: b.uid,
    title: b.title,
    version: b.version,
    updatedAt: b.updated_at,
    updatedBy: b.updated_by.name,
    ...personalOf(b),
  };
}

function toRef(r: WireRef): BoardRef {
  return { uid: r.uid, title: r.title, ...personalOf(r) };
}

/**
 * A `GET /boards` answer (plan #216 Part 1 §4.2). An old server, one without board search, sends no
 * `applied`, `tagsStale` or item `tags`: they read as null, 0 and null. Absence is checked with
 * `Object.hasOwn`, since the generated types call every member required.
 */
function toBoardPage(list: components['schemas']['BoardList']): BoardPage {
  return {
    items: list.items.map((x) => ({
      ...toSummary(x),
      tags: Object.hasOwn(x, 'tags') ? x.tags : null,
    })),
    truncated: list.truncated,
    applied: Object.hasOwn(list, 'applied') ? list.applied : null,
    tagsStale: Object.hasOwn(list, 'tagsStale') ? list.tagsStale : 0,
  };
}

/** A Starred or Recent answer: an old server's (no `applied`) is `truncated` false, `applied` null. */
function toRefPage(list: components['schemas']['BoardRefList']): RefPage {
  return {
    items: list.items.map(toRef),
    truncated: Object.hasOwn(list, 'truncated') ? list.truncated : false,
    applied: Object.hasOwn(list, 'applied') ? {} : null,
  };
}

type WireSpec = WireBoard['spec'];
type WirePanel = WireSpec['panels'][number];

/**
 * A panel the server sent, as the client's union (plan #198 Part 1 §3.3): a widget kind without a
 * query, else a data panel, which must have one or a list of them (board spec v15). The server
 * sends only valid specs; a data panel without either is a bad response.
 */
function toPanel(p: WirePanel): PanelSpec {
  const { query, queries, vis, ...rest } = p;
  const kind = vis.kind;
  if (isWidgetKind(kind)) return { ...rest, vis: { ...vis, kind } };
  // A data panel has a query or, from board spec v15, its queries (#204).
  if (queries !== undefined) return { ...rest, queries, vis: { ...vis, kind } };
  if (query === undefined) {
    throw new ApiError('badResponse', `panel ${p.id} has no query`);
  }
  return { ...rest, query, vis: { ...vis, kind } };
}

function toSpec(s: WireSpec): BoardSpec {
  return {
    ...s,
    panels: s.panels.map(toPanel),
    sections: s.sections.map((x) => ({ ...x, panels: x.panels.map(toPanel) })),
  };
}

/** A board from the wire. */
export function toBoard(b: WireBoard): Board {
  return { ...toSummary(b), etag: b.etag, spec: toSpec(b.spec) };
}

// The generated request types make timeout_ms required because it has a default (the generator's
// default-non-nullable rule); the BFF applies the default, so the client omits it when unset.
type RangeBody = components['schemas']['PromRangeRequest'];
type InstantBody = components['schemas']['PromInstantRequest'];
type LogsBody = components['schemas']['LogqlRangeRequest'];
type VolumeBody = components['schemas']['LogqlVolumeRequest'];
type PatternsBody = components['schemas']['LogqlPatternsRequest'];
type VariableValuesBody = components['schemas']['VariableValuesRequest'];

/** The label filters as the bodies carry them (#193): `{name, value}`, omitted when there is none. */
function filtersMember(f: readonly LabelFilter[] | undefined): {
  filters?: { name: string; value: string }[];
} {
  return f === undefined || f.length === 0
    ? {}
    : { filters: f.map(({ key, value }) => ({ name: key, value })) };
}

/** A query's data interval (ADR-0092), omitted at the server's own 15 s. */
const scrapeMember = (ms: number | undefined): { scrape_ms?: number } =>
  ms === undefined ? {} : { scrape_ms: ms };

function topMember(top: RangeRequest['top']) {
  if (top === undefined) return {};
  const { many, buckets = false, ...of } = top;
  const rest = { ...of, buckets };
  if (many === undefined) return { top: rest };
  const { series, asOfMs, eachMoment } = many;
  return {
    top: {
      ...rest,
      many: {
        series,
        ...(asOfMs === undefined ? {} : { as_of: asOfMs }),
        ...(eachMoment === true ? { each_moment: true } : {}),
      },
    },
  };
}

/** The range request body; the optional members only when given. */
function rangeBody(req: RangeRequest): RangeBody {
  return {
    query: req.query,
    from: req.fromMs,
    to: req.toMs,
    width_px: req.widthPx,
    ...(req.timeoutMs === undefined ? {} : { timeout_ms: req.timeoutMs }),
    ...(req.vars === undefined ? {} : { vars: { ...req.vars } }),
    ...(req.rate === undefined ? {} : { rate: req.rate }),
    ...(req.stepMs === undefined ? {} : { step_ms: req.stepMs }),
    ...scrapeMember(req.scrapeMs),
    ...(req.rangeMs === undefined ? {} : { range_ms: req.rangeMs }),
    ...(req.rank === undefined ? {} : { rank: req.rank }),
    ...(req.rank !== undefined && req.rankFinite === true ? { rank_finite: true } : {}),
    ...topMember(req.top),
    ...filtersMember(req.filters),
  } as RangeBody;
}

/** The fetch options of a range request: its signal and `priority` (never in the body). */
function rangeInit(req: RangeRequest, signal: AbortSignal | undefined) {
  return {
    ...(signal === undefined ? {} : { signal }),
    ...(req.priority === undefined ? {} : { priority: req.priority }),
  };
}

/** The scope the BFF used (`X-Pulsus-Scope-Epoch`, `-Seq`, #304 §A.2); null when it sent none. */
function scopeOf(r: Response): ScopeStamp | null {
  const epoch = r.headers.get('X-Pulsus-Scope-Epoch');
  const seq = Number(r.headers.get('X-Pulsus-Scope-Seq') ?? '');
  return epoch === null || epoch === '' || !Number.isSafeInteger(seq) ? null : { epoch, seq };
}

/** `queryError`, and a 429's `Retry-After` in `detail.hint.retryAfter`, as the rule routes have it. */
function refusedQuery(
  r: Response,
  error: unknown,
  planned?: Parameters<typeof queryError>[2],
): ApiError {
  const e = queryError(r.status, error, planned);
  const after = r.status === 429 ? r.headers.get('Retry-After') : null;
  if (after !== null) e.detail.hint = { ...e.detail.hint, retryAfter: after };
  return e;
}

/** `refusedQuery` with the response's scope (a `scope_denied` drops the tenant's store, §4.5). */
function rangeError(r: Response, error: unknown): ApiError {
  const e = refusedQuery(r, error);
  const sc = scopeOf(r);
  if (sc !== null) e.scope = sc;
  return e;
}

/** A range result with its response's scope, when it had one. */
function scoped(res: RangeResult, r: Response): RangeResult {
  const sc = scopeOf(r);
  return sc === null ? res : { ...res, scope: sc };
}

/** A range body read as JSON; a body that is not JSON is `badResponse`. */
async function jsonOf(body: ReadableStream<Uint8Array>): Promise<unknown> {
  try {
    return (await new Response(body).json()) as unknown;
  } catch (e) {
    if (isAbort(e)) throw e;
    throw new ApiError('badResponse', 'the range body is not JSON');
  }
}

/** Runs a query request: an abort is re-thrown unchanged, any other rejection is `network`. */
async function send<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (isAbort(e)) throw e;
    throw new ApiError('network', 'the BFF could not be reached');
  }
}

/** Decodes a 200 body; a body the decoder refuses is `badResponse`. */
function decoded<T>(decode: (b: unknown) => T, body: unknown): T {
  try {
    return decode(body);
  } catch (e) {
    if (e instanceof DecodeError) {
      throw new ApiError('badResponse', `${e.message} at ${e.path === '' ? '/' : e.path}`);
    }
    throw e;
  }
}

/** The query of a `/prom/*` read: `match` repeated in order and omitted when empty. */
/** The query of a log label lookup: `query` only when non-empty, `limit` only when given. */
function logQuery(
  tenant: string,
  req: LogMatchRequest,
): { tenant: string; from: number; to: number; query?: string; limit?: number } {
  return {
    tenant,
    from: req.fromMs,
    to: req.toMs,
    ...(req.query === undefined || req.query === '' ? {} : { query: req.query }),
    ...(req.limit === undefined ? {} : { limit: req.limit }),
  };
}

function matchQuery(
  tenant: string,
  req: PromMatchRequest,
): { tenant: string; from: number; to: number; match?: string[]; limit?: number } {
  return {
    tenant,
    from: req.fromMs,
    to: req.toMs,
    ...(req.match === undefined || req.match.length === 0 ? {} : { match: [...req.match] }),
    ...(req.limit === undefined ? {} : { limit: req.limit }),
  };
}

const DATA_SOURCE_STATES = {
  not_checked: 'notChecked',
  ok: 'ok',
  unreachable: 'unreachable',
  unauthorised: 'unauthorised',
  error: 'error',
} as const;

/** The field errors of an error envelope. */
function fieldsOf(error: unknown) {
  const fields = (error as Partial<ErrorEnvelope> | undefined)?.error?.fields ?? [];
  return fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key }));
}

interface Result<T> {
  data?: T;
  error?: unknown;
  response: Response;
}

/**
 * Runs one boards request: a thrown fetch error is `network` (an abort is re-thrown), 404
 * `notFound`, 400 (or a folder's taken title) `invalid` with the envelope's fields, 409 `BoardConflictError` or a move's
 * `conflict` (#879), 503 `unavailable` (the configuration store; plan #216 Part 2a); any other status without a body of
 * the success type is `unknown` with the envelope's message.
 */
async function call<T>(request: () => Promise<Result<T>>, ok: number): Promise<T | undefined> {
  let r: Result<T>;
  try {
    r = await request();
  } catch (e) {
    if (isAbort(e)) throw e;
    throw new ApiError('network', 'the BFF could not be reached');
  }
  const status = r.response.status;
  if (status === ok) return r.data;
  if (status === 404) throw new ApiError('notFound', messageOf(r.error, status));
  const hint = (r.error as Partial<ErrorEnvelope> | undefined)?.error?.hint;
  // A folder's title that is taken is a refused field for the page, though the server answers 409.
  if (status === 400 || hint?.['reason'] === 'title_taken') {
    throw new ApiError('invalid', messageOf(r.error, status), {
      fields: fieldsOf(r.error),
      ...(hint === undefined ? {} : { detail: { hint } }),
    });
  }
  if (status === 409) {
    const current = (r.error as Partial<WireConflict> | undefined)?.current;
    if (current !== undefined)
      throw new BoardConflictError(toBoard(current), messageOf(r.error, status));
    // A move that asks first (#879, IA-029): the counts go with its hint.
    const { error, ...counts } = (r.error ?? {}) as Partial<ErrorEnvelope>;
    const reason = error?.hint?.['reason'];
    if (error !== undefined && (reason === 'confirm' || reason === 'share'))
      throw new ApiError('conflict', error.message, {
        detail: { hint: { ...error.hint, ...counts } },
      });
    if (reason === 'uid_taken')
      throw new ApiError('conflict', messageOf(r.error, status), { detail: { hint: { reason } } });
  }
  if (status === 403) throw new ApiError('forbidden', messageOf(r.error, status));
  if (status === 503) throw new ApiError('unavailable', messageOf(r.error, status));
  throw new ApiError('unknown', messageOf(r.error, status));
}

function required<T>(v: T | undefined): T {
  if (v === undefined) throw new ApiError('unknown', 'the BFF sent no body');
  return v;
}

const ifMatch = (etag: string) => ({ 'If-Match': `"${etag}"` });

type WireRule = components['schemas']['AlertRule'];
type WireRuleConflict = components['schemas']['AlertRuleConflict'];

/** A rule from the wire with the client's spec type (the server sends only valid specs). */
function toRule(r: WireRule): AlertRule {
  return { ...r, spec: r.spec };
}

/** The client's spec as the generated body type (its arrays are read-only). */
function wireSpec(spec: AlertRuleSpec): components['schemas']['AlertRuleSpec'] {
  return spec as unknown as components['schemas']['AlertRuleSpec'];
}

/**
 * The rule list's filters as query parameters (#529, #576), each only when given; the list and
 * the export send the same names (#672 §3.4).
 */
function ruleFilterQuery(req: Omit<RuleListRequest, 'cursor'>) {
  const joined = (v: readonly string[] | undefined): string | undefined =>
    v === undefined || v.length === 0 ? undefined : v.join(',');
  const kind = joined(req.kind);
  const severity = joined(req.severity);
  const state = joined(req.state);
  return {
    ...(req.q !== undefined && req.q !== '' ? { q: req.q } : {}),
    ...(req.link === undefined ? {} : { link: req.link }),
    ...(req.board === undefined || req.board === '' ? {} : { board: req.board }),
    ...(req.team === undefined || req.team === '' ? {} : { team: req.team }),
    ...(req.folder === undefined || req.folder === '' ? {} : { folder: req.folder }),
    ...(kind === undefined ? {} : { kind }),
    ...(severity === undefined ? {} : { severity }),
    ...(state === undefined ? {} : { state }),
  };
}

/**
 * Runs one alert rule request (#528 §3.1): a thrown fetch error is `network` (an abort is
 * re-thrown), 400 `invalid` with the spec-relative `fields`, 403 `forbidden` a `ForbiddenError`
 * (#530), with reason `idempotency_replay_forbidden` a `ReplayForbiddenError` (#527), and any
 * other 403 `scopeDenied`, 404 `notFound`, 413 `invalid` without fields (the body is too large; an
 * answer, #527), 409 with `current` a
 * `RuleConflictError`, with hint `reason` `managed` a `RuleManagedError` (T11-019) and with
 * `unlinked` or `panelChanged` `conflict` with the hint (a re-sync's refusals, #674), 422
 * `conflict` with the envelope's hint (a create's
 * Idempotency-Key sent with another spec, #629), 429 `busy` (Retry-After in
 * `detail.hint.retryAfter`), 503 `unavailable`; any other status, or none of the success body,
 * `unknown`.
 */
async function callRule<T>(
  request: () => Promise<Result<T>>,
  ok: number,
  empty = false,
): Promise<T> {
  let r: Result<T>;
  try {
    r = await request();
  } catch (e) {
    if (isAbort(e)) throw e;
    throw new ApiError('network', 'the BFF could not be reached');
  }
  const status = r.response.status;
  if (status === ok) {
    if (empty) return undefined as T;
    if (r.data === undefined) throw new ApiError('unknown', 'the BFF sent no body');
    return r.data;
  }
  throw ruleError(r.response, r.error);
}

/** A failed rule route's error, as `callRule` maps it. */
function ruleError(response: Response, error: unknown): Error {
  const status = response.status;
  const r = { response, error };
  const message = messageOf(r.error, status);
  switch (status) {
    case 400:
      return new ApiError('invalid', message, { fields: fieldsOf(r.error) });
    case 403: {
      const e = (r.error as Partial<ErrorEnvelope> | undefined)?.error;
      if (e?.code === 'forbidden' && e.hint?.['reason'] === 'idempotency_replay_forbidden') {
        return new ReplayForbiddenError(message);
      }
      if (e?.code === 'forbidden') {
        const hint = e.hint ?? {};
        const access = hint['request_access'];
        return new ForbiddenError(
          typeof hint['reason'] === 'string' ? hint['reason'] : '',
          typeof access === 'object' && access !== null ? access : {},
          message,
        );
      }
      return new ApiError('scopeDenied', message);
    }
    case 404:
      return new ApiError('notFound', message);
    case 413:
      // The server read the request and refused its size: an answer, never a lost request.
      return new ApiError('invalid', message);
    case 409: {
      const c = r.error as Partial<WireRuleConflict> | undefined;
      const hint = (r.error as Partial<ErrorEnvelope> | undefined)?.error?.hint;
      if (hint?.['reason'] === 'managed') return new RuleManagedError(message);
      // A re-sync's refusals without a current rule (#674 §3.2): see `conflictReason`.
      if (hint?.['reason'] === 'unlinked' || hint?.['reason'] === 'panelChanged') {
        return new ApiError('conflict', message, { detail: { hint } });
      }
      if (c?.current !== undefined) {
        return new RuleConflictError(
          toRule(c.current),
          c.submitted === undefined ? null : c.submitted,
          message,
        );
      }
      break;
    }
    case 422: {
      const hint = (r.error as Partial<ErrorEnvelope> | undefined)?.error?.hint;
      return new ApiError('conflict', message, hint === undefined ? {} : { detail: { hint } });
    }
    case 429: {
      const after = r.response.headers.get('Retry-After');
      return new ApiError('busy', message, {
        detail: after === null ? {} : { hint: { retryAfter: after } },
      });
    }
    case 503:
      return new ApiError('unavailable', message);
  }
  return new ApiError('unknown', message);
}

/**
 * An overlay read's answer (#526, #647): 304 → `prior` itself; 200 → the body with its ETag; else
 * 400 `invalid`, 403 `scopeDenied`, 404 `notFound`, 503 `unavailable`, or `unknown`.
 */
function overlaysAnswer<D extends object, T>(
  r: { readonly data?: D; readonly error?: unknown; readonly response: Response },
  prior: T | undefined,
): T | (D & { readonly etag: string | null }) {
  const status = r.response.status;
  if (status === 304 && prior !== undefined) return prior;
  if (status === 200 && r.data !== undefined) {
    return { ...r.data, etag: r.response.headers.get('ETag') };
  }
  const message = messageOf(r.error, status);
  throw status === 400
    ? new ApiError('invalid', message, { fields: fieldsOf(r.error) })
    : new ApiError(
        status === 403
          ? 'scopeDenied'
          : status === 404
            ? 'notFound'
            : status === 503
              ? 'unavailable'
              : 'unknown',
        message,
      );
}

export class HttpApi implements Api {
  /** The session's tenant slugs, once `getSession` has answered. */
  private tenants: ReadonlySet<string> | null = null;
  private readonly contacts: HttpContacts;
  private readonly routing: HttpRouting;

  private readonly client: Client<paths>;

  /** With `gate` every call goes through it (#60). */
  constructor(
    client?: Client<paths>,
    private readonly gate?: SessionGate,
  ) {
    this.client = client ??= createClient<paths>({
      baseUrl: '',
      ...(gate === undefined ? {} : { fetch: gate.fetch }),
    });
    this.contacts = new HttpContacts(client);
    this.routing = new HttpRouting(client);
  }

  async getSession(signal?: AbortSignal): Promise<Session> {
    let result;
    try {
      result = await this.client.GET(
        '/api/dash/v1/bootstrap',
        signal === undefined ? {} : { signal },
      );
    } catch (e) {
      if (isAbort(e)) throw e;
      throw new ApiError('network', 'the BFF could not be reached');
    }
    const { data, error, response } = result;
    if (response.status === 404) throw new ApiError('notFound', messageOf(error, 404));
    if (data === undefined) throw new ApiError('unknown', messageOf(error, response.status));
    const session = toSession(data);
    this.tenants = new Set(session.tenants.map((t) => t.slug));
    this.gate?.become(session.user.id);
    return session;
  }

  /** Boards belong to the organisation; an unknown tenant is still `notFound`. */
  private checkTenant(tenant: string): void {
    if (this.tenants !== null && !this.tenants.has(tenant)) {
      throw new ApiError('notFound', `tenant ${tenant} not found`);
    }
  }

  /** `q` is sent only when non-empty, `tag` only when given (plan #216 Part 1 §4.2). */
  async listBoards(
    tenant: string,
    signal?: AbortSignal,
    f?: { readonly q?: string; readonly tag?: string },
  ): Promise<BoardPage> {
    this.checkTenant(tenant);
    const query = {
      ...(f?.q !== undefined && f.q !== '' ? { q: f.q } : {}),
      ...(f?.tag !== undefined ? { tag: f.tag } : {}),
    };
    const list = required(
      await call(
        () =>
          this.client.GET('/api/dash/v1/boards', {
            params: { query },
            ...(signal === undefined ? {} : { signal }),
          }),
        200,
      ),
    );
    return toBoardPage(list);
  }

  async getBoard(tenant: string, uid: string, signal?: AbortSignal): Promise<Board> {
    this.checkTenant(tenant);
    const b = await call(
      () =>
        this.client.GET('/api/dash/v1/boards/{uid}', {
          params: { path: { uid } },
          ...(signal === undefined ? {} : { signal }),
        }),
      200,
    );
    return toBoard(required(b));
  }

  /** `folder` is sent only when it isn't the top level: a server without folders refuses it (#877). */
  async createBoard(tenant: string, spec: BoardSpec, folder = ROOT_FOLDER): Promise<Board> {
    this.checkTenant(tenant);
    const body = folder === ROOT_FOLDER ? { spec } : { spec, folder };
    const b = await call(() => this.client.POST('/api/dash/v1/boards', { body }), 201);
    return toBoard(required(b));
  }

  raw(request: Request, ms?: number): Promise<Response> {
    return this.gate === undefined ? fetch(request) : this.gate.fetch(request, ms);
  }

  async getBoardTree(tenant: string, signal?: AbortSignal): Promise<BoardTree> {
    this.checkTenant(tenant);
    const init = signal === undefined ? {} : { signal };
    return required(await call(() => this.client.GET('/api/dash/v1/board-tree', init), 200));
  }

  async createFolder(tenant: string, title: string, parent: string, uid?: string): Promise<Folder> {
    this.checkTenant(tenant);
    const body = { title, parent, ...(uid === undefined ? {} : { uid }) };
    return required(await call(() => this.client.POST('/api/dash/v1/folders', { body }), 201));
  }

  async updateFolder(tenant: string, uid: string, change: FolderChange): Promise<Folder> {
    this.checkTenant(tenant);
    const init = { params: { path: { uid } }, body: change };
    return required(await call(() => this.client.PATCH('/api/dash/v1/folders/{uid}', init), 200));
  }

  async deleteFolder(tenant: string, uid: string): Promise<FolderDeleted> {
    this.checkTenant(tenant);
    const init = { params: { path: { uid } } };
    return required(await call(() => this.client.DELETE('/api/dash/v1/folders/{uid}', init), 200));
  }

  async moveBoard(
    tenant: string,
    uid: string,
    folder: string,
    confirm = false,
    shares?: number,
  ): Promise<void> {
    this.checkTenant(tenant);
    const init = {
      params: { path: { uid } },
      body: {
        folder,
        ...(confirm ? { confirm } : {}),
        ...(shares === undefined ? {} : { shares }),
      },
    };
    await call(() => this.client.PUT('/api/dash/v1/boards/{uid}/folder', init), 204);
  }

  async saveBoard(
    tenant: string,
    uid: string,
    etag: string,
    spec: BoardSpec,
    message?: string,
  ): Promise<SaveResult> {
    this.checkTenant(tenant);
    const r = required(
      await call(
        () =>
          this.client.PUT('/api/dash/v1/boards/{uid}', {
            params: { path: { uid }, header: ifMatch(etag) },
            body: message === undefined ? { spec } : { spec, message },
          }),
        200,
      ),
    );
    return { board: toBoard(r.board), changed: r.changed };
  }

  async deleteBoard(tenant: string, uid: string, etag: string): Promise<void> {
    this.checkTenant(tenant);
    await call(
      () =>
        this.client.DELETE('/api/dash/v1/boards/{uid}', {
          params: { path: { uid }, header: ifMatch(etag) },
        }),
      204,
    );
  }

  async listStarred(tenant: string, signal?: AbortSignal): Promise<RefPage> {
    this.checkTenant(tenant);
    const list = await call(
      () =>
        this.client.GET('/api/dash/v1/me/starred-boards', signal === undefined ? {} : { signal }),
      200,
    );
    return toRefPage(required(list));
  }

  async setStarred(tenant: string, uid: string, starred: boolean): Promise<void> {
    this.checkTenant(tenant);
    const init = { params: { path: { uid } } };
    await call(
      () =>
        starred
          ? this.client.PUT('/api/dash/v1/me/starred-boards/{uid}', init)
          : this.client.DELETE('/api/dash/v1/me/starred-boards/{uid}', init),
      204,
    );
  }

  async listRecent(tenant: string, signal?: AbortSignal, limit?: number): Promise<RefPage> {
    this.checkTenant(tenant);
    const list = await call(
      () =>
        this.client.GET('/api/dash/v1/me/recent-boards', {
          params: { query: { limit: limit ?? RECENT_LIMIT } },
          ...(signal === undefined ? {} : { signal }),
        }),
      200,
    );
    return toRefPage(required(list));
  }

  async recordView(tenant: string, uid: string, at: number, signal?: AbortSignal): Promise<void> {
    this.checkTenant(tenant);
    await call(
      () =>
        this.client.PUT('/api/dash/v1/me/recent-boards/{uid}', {
          params: { path: { uid }, query: { at } },
          ...(signal === undefined ? {} : { signal }),
        }),
      204,
    );
  }

  /** `GET /annotations?from&to` (no `limit`: the server's 500); 503 → `unavailable`. */
  async listAnnotations(
    tenant: string,
    w: { fromMs: number; toMs: number },
    signal?: AbortSignal,
  ): Promise<AnnotationList> {
    this.checkTenant(tenant);
    let r;
    try {
      r = await this.client.GET('/api/dash/v1/annotations', {
        params: { query: { from: w.fromMs, to: w.toMs } },
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (e) {
      if (isAbort(e)) throw e;
      throw new ApiError('network', 'the BFF could not be reached');
    }
    const status = r.response.status;
    if (status === 200) return required(r.data);
    if (status === 503) throw new ApiError('unavailable', messageOf(r.error, status));
    if (status === 400) {
      throw new ApiError('invalid', messageOf(r.error, status), { fields: fieldsOf(r.error) });
    }
    throw new ApiError('unknown', messageOf(r.error, status));
  }

  logFields(): Promise<LogFieldsApi> {
    return import('./http/logFields').then((m) => new m.HttpLogFields(this.client));
  }

  promBrowse(): Promise<PromBrowseApi> {
    return import('./http/promBrowse').then((m) => new m.HttpPromBrowse(this.client));
  }

  traces(): Promise<TracesApi> {
    return import('./http/traces').then((m) => new m.HttpTraces(this.client));
  }

  users(): Promise<UsersApi> {
    return import('./http/users').then((m) => new m.HttpUsers(this.client));
  }

  silences(): Promise<SilencesApi> {
    return import('./http/silences').then((m) => new m.HttpSilences(this.client));
  }

  savedQueries(): Promise<SavedQueriesApi> {
    return import('./http/savedQueries').then((m) => new m.HttpSavedQueries(this.client));
  }

  boardHistory(): Promise<BoardHistoryApi> {
    return import('./http/boardHistory').then((m) => new m.HttpBoardHistory(this.client));
  }

  audit(): Promise<AuditApi> {
    return import('./http/audit').then((m) => new m.HttpAudit(this.client));
  }

  tokens(): Promise<TokensApi> {
    return import('./http/tokens').then((m) => new m.HttpTokens(this.client));
  }

  /** Not through the gate: a page whose session is over, or somebody else's by now, is signed out. */
  async signOut(everywhere = false): Promise<'out' | 'others'> {
    const user = this.gate?.user() ?? null;
    const r = await fetch('/auth/logout', {
      method: 'POST',
      headers: {
        ...(user === null ? {} : { [USER_HEADER]: user }),
        ...(everywhere ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(everywhere ? { body: '{"everywhere":true}' } : {}),
    });
    const { status } = r;
    if (status === 204) return 'out';
    const why = await refusal(r);
    if (why === null) throw new ApiError('unavailable', `HTTP ${String(status)}`);
    return why === 'user_changed' ? 'others' : 'out';
  }

  /**
   * `POST …/query/promql/range` (plan #68 D2 §4.1): with a range decoder (an MT engine booted) it
   * asks for DSF and hands the body to the engine unparsed (a body waits in the decoder's queue
   * while both engine decodes are open, #556, pausing at the queue's byte bound, #609); a declined
   * body (`limit`, `ids`, `gone`, or `busy` with no decode of the decoder's own open) is retried
   * once as JSON, marked `rum:dsf_declined`; an `error/1` row is its class's `ApiError`; a malformed
   * body is `internal`. Without a decoder, or on a JSON answer, the JSON decode.
   */
  async queryRange(tenant: string, req: RangeRequest, signal?: AbortSignal): Promise<RangeResult> {
    const decoder = rangeDecoder();
    if (decoder === null) return this.rangeJson(tenant, req, signal);
    const { data, error, response } = await send(() =>
      this.client.POST(RANGE_ROUTE, {
        params: { query: { tenant } },
        body: rangeBody(req),
        headers: { Accept: DSF_ACCEPT },
        parseAs: 'stream',
        ...rangeInit(req, signal),
      }),
    );
    req.onHeaders?.();
    if (data === undefined || data === null) throw rangeError(response, error);
    return this.rangeBodyOf(data, response, decoder, signal, () =>
      this.rangeJson(tenant, req, signal),
    );
  }

  /**
   * A range body (`queryRange`'s, and a backtest chunk's on `route`): JSON when the answer is
   * JSON, else the engine's DSF decode; a declined body is `retryJson`'s answer, marked
   * `rum:dsf_declined`; an `error/1` row is its class's `ApiError`; a malformed body `internal`.
   */
  private async rangeBodyOf<T>(
    body: ReadableStream<Uint8Array>,
    response: Response,
    decoder: RangeDecoder,
    signal: AbortSignal | undefined,
    retryJson: () => Promise<T>,
    route: string = RANGE_ROUTE,
  ): Promise<RangeResult | T> {
    const type = response.headers.get('Content-Type') ?? '';
    if (!type.startsWith(DSF_TYPE)) {
      // A JSON answer (a BFF that does not serve DSF): the JSON decode, unchanged.
      return scoped(decoded(decodeRange, await jsonOf(body)), response);
    }
    let m: DecodedRange;
    try {
      m = await decoder.decode(body, signal);
    } catch (e) {
      if (e instanceof EngineDeclined) {
        decodeStats.retried++;
        decodeStats.retriedBy[e.reason]++;
        dsfDeclined(e.reason, route);
        return retryJson();
      }
      if (e instanceof DecodeFailed) {
        if (e.kind === 'error' && e.row !== null) {
          const err = errorFromRow(e.row, e.coverage, e.planned);
          const sc = scopeOf(response);
          if (sc !== null) err.scope = sc;
          throw err;
        }
        throw wireInvalid(e.message, route);
      }
      if (isAbort(e)) throw e;
      throw new ApiError('network', 'the BFF could not be reached');
    }
    const assembled = this.assemble(decoder, m);
    const sc = scopeOf(response);
    // The series array stays the registered one (by reference, ADR-0034); only the result is new.
    if (sc !== null) Object.assign(assembled, { scope: sc });
    return assembled;
  }

  /** The `RangeResult` of a decoded message, its series registered against the chunk. */
  private assemble(decoder: RangeDecoder, m: DecodedRange): RangeResult {
    let result: RangeResult;
    try {
      result = rangeFromDecoded(m, Date.now());
    } catch (e) {
      // The chunk is in the worker's table already, and no array will hold it.
      decoder.release(m);
      if (e instanceof DecodeError) {
        throw wireInvalid(`${e.message} at ${e.path === '' ? '/' : e.path}`);
      }
      throw e;
    }
    decoder.register(result.series, m);
    return result;
  }

  private async rangeJson(
    tenant: string,
    req: RangeRequest,
    signal?: AbortSignal,
  ): Promise<RangeResult> {
    // Read as a stream, so `onHeaders` fires when the headers arrive, before the body (#562).
    const { data, error, response } = await send(() =>
      this.client.POST(RANGE_ROUTE, {
        params: { query: { tenant } },
        body: rangeBody(req),
        parseAs: 'stream',
        ...rangeInit(req, signal),
      }),
    );
    req.onHeaders?.();
    if (data === undefined || data === null) throw rangeError(response, error);
    let json: unknown;
    try {
      json = await new Response(data).json();
    } catch (e) {
      if (isAbort(e)) throw e;
      throw new ApiError('badResponse', 'the range body is not JSON');
    }
    return scoped(decoded(decodeRange, json), response);
  }

  async queryInstant(
    tenant: string,
    req: InstantRequest,
    signal?: AbortSignal,
  ): Promise<InstantResult> {
    const body = {
      query: req.query,
      at: req.atMs,
      ...(req.timeoutMs === undefined ? {} : { timeout_ms: req.timeoutMs }),
      ...(req.vars === undefined ? {} : { vars: { ...req.vars } }),
      ...(req.stepMs === undefined ? {} : { step_ms: req.stepMs }),
      ...scrapeMember(req.scrapeMs),
      ...(req.rangeMs === undefined ? {} : { range_ms: req.rangeMs }),
      ...filtersMember(req.filters),
    } as InstantBody;
    const { data, error, response } = await send(() =>
      this.client.POST('/api/dash/v1/query/promql/instant', {
        params: { query: { tenant } },
        body,
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    if (data === undefined) throw refusedQuery(response, error);
    return decoded(decodeInstant, data);
  }

  async checkDataSource(tenant: string, signal?: AbortSignal): Promise<DataSourceStatus> {
    const { data, error, response } = await send(() =>
      this.client.GET('/api/dash/v1/datasource/check', {
        params: { query: { tenant } },
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    if (data === undefined) throw queryError(response.status, error);
    const state = DATA_SOURCE_STATES[data.state];
    return data.checked_at === undefined ? { state } : { state, checkedAtMs: data.checked_at };
  }

  /** POST …/query/logql/range: the optional members only when given (plan #65 Part B §4.4). */
  async queryLogs(tenant: string, req: LogsRequest, signal?: AbortSignal): Promise<LogsResult> {
    const body = {
      query: req.query,
      from: req.fromMs,
      to: req.toMs,
      width_px: req.widthPx,
      ...(req.minStepMs === undefined ? {} : { min_step_ms: req.minStepMs }),
      ...scrapeMember(req.scrapeMs),
      ...(req.limit === undefined ? {} : { limit: req.limit }),
      ...(req.direction === undefined ? {} : { direction: req.direction }),
      ...(req.cursor === undefined ? {} : { cursor: req.cursor }),
      ...(req.timeoutMs === undefined ? {} : { timeout_ms: req.timeoutMs }),
      ...(req.vars === undefined ? {} : { vars: { ...req.vars } }),
      ...filtersMember(req.filters),
    } as LogsBody;
    const decoder = wantLogDecoder();
    const { data, error, response } = await send(() =>
      this.client.POST('/api/dash/v1/query/logql/range', {
        params: { query: { tenant } },
        body,
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    if (data === undefined) throw refusedQuery(response, error, decodeLogqlPlanned);
    return decoded((await decoder(signal)).decodeLogs, data);
  }

  /** POST …/query/logql/volume. */
  async queryVolume(
    tenant: string,
    req: VolumeRequest,
    signal?: AbortSignal,
  ): Promise<VolumeResult> {
    const body = {
      query: req.query,
      from: req.fromMs,
      to: req.toMs,
      width_px: req.widthPx,
      ...(req.timeoutMs === undefined ? {} : { timeout_ms: req.timeoutMs }),
      ...(req.vars === undefined ? {} : { vars: { ...req.vars } }),
      ...filtersMember(req.filters),
    } as VolumeBody;
    const decoder = wantLogDecoder();
    const { data, error, response } = await send(() =>
      this.client.POST('/api/dash/v1/query/logql/volume', {
        params: { query: { tenant } },
        body,
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    if (data === undefined) throw refusedQuery(response, error, decodeLogqlPlanned);
    return decoded((await decoder(signal)).decodeVolume, data);
  }

  /**
   * POST …/query/logql/patterns (T26-041): the optional members only when given; the body decodes in
   * its own chunk (`decodePatterns`), loaded with the first answer.
   */
  async queryPatterns(
    tenant: string,
    req: PatternsRequest,
    signal?: AbortSignal,
  ): Promise<PatternsResult> {
    const body = {
      query: req.query,
      from: req.fromMs,
      to: req.toMs,
      baseline: req.baseline,
      ...(req.templates === undefined ? {} : { templates: [...req.templates] }),
      ...(req.timeoutMs === undefined ? {} : { timeout_ms: req.timeoutMs }),
      ...(req.vars === undefined ? {} : { vars: { ...req.vars } }),
      ...filtersMember(req.filters),
    } as PatternsBody;
    const { data, error, response } = await send(() =>
      this.client.POST('/api/dash/v1/query/logql/patterns', {
        params: { query: { tenant } },
        body,
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    if (data === undefined) throw refusedQuery(response, error, decodeLogqlPlanned);
    const { decodePatterns } = await import('../data/decodePatterns');
    return decoded(decodePatterns, data);
  }

  async promLabels(
    tenant: string,
    req: PromMatchRequest,
    signal?: AbortSignal,
  ): Promise<PromValues> {
    const { data, error, response } = await send(() =>
      this.client.GET('/api/dash/v1/prom/labels', {
        params: { query: matchQuery(tenant, req) },
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    if (data === undefined) throw queryError(response.status, error);
    return decoded(decodeValues, data);
  }

  async promLabelValues(
    tenant: string,
    name: string,
    req: PromMatchRequest,
    signal?: AbortSignal,
  ): Promise<PromValues> {
    const { data, error, response } = await send(() =>
      this.client.GET('/api/dash/v1/prom/label/{name}/values', {
        params: { path: { name }, query: matchQuery(tenant, req) },
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    if (data === undefined) throw queryError(response.status, error);
    return decoded(decodeValues, data);
  }

  async promSeries(
    tenant: string,
    req: PromMatchRequest & { readonly match: readonly [string, ...string[]] },
    signal?: AbortSignal,
  ): Promise<PromSeriesSet> {
    const { data, error, response } = await send(() =>
      this.client.GET('/api/dash/v1/prom/series', {
        params: { query: { ...matchQuery(tenant, req), match: [...req.match] } },
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    if (data === undefined) throw queryError(response.status, error);
    return decoded(decodeSeriesSet, data);
  }

  /** GET …/logs/labels (plan #66 Part A §3.2). */
  async logLabels(tenant: string, req: LogMatchRequest, signal?: AbortSignal): Promise<PromValues> {
    const { data, error, response } = await send(() =>
      this.client.GET('/api/dash/v1/logs/labels', {
        params: { query: logQuery(tenant, req) },
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    if (data === undefined) throw queryError(response.status, error);
    return decoded(decodeValues, data);
  }

  /** GET …/logs/label/{name}/values; openapi-fetch percent-encodes `name`. */
  async logLabelValues(
    tenant: string,
    name: string,
    req: LogMatchRequest,
    signal?: AbortSignal,
  ): Promise<PromValues> {
    const { data, error, response } = await send(() =>
      this.client.GET('/api/dash/v1/logs/label/{name}/values', {
        params: { path: { name }, query: logQuery(tenant, req) },
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    if (data === undefined) throw queryError(response.status, error);
    return decoded(decodeValues, data);
  }

  /** POST …/variables/values (plan #289 §3.5): errors as the query routes'. */
  async variableValues(
    tenant: string,
    req: VariableValuesRequest,
    signal?: AbortSignal,
  ): Promise<VariableValues> {
    const body = {
      lang: req.lang,
      query: req.query,
      from: req.fromMs,
      to: req.toMs,
      ...(req.vars === undefined ? {} : { vars: { ...req.vars } }),
      ...(req.limit === undefined ? {} : { limit: req.limit }),
    } as VariableValuesBody;
    const { data, error, response } = await send(() =>
      this.client.POST('/api/dash/v1/variables/values', {
        params: { query: { tenant } },
        body,
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    if (data === undefined) throw refusedQuery(response, error);
    return {
      planned: { label: data.planned.label, match: data.planned.match ?? null },
      values: data.values,
      truncated: data.completeness.truncated,
    };
  }

  async promMetadata(
    tenant: string,
    req: { readonly metric?: string; readonly limit?: number },
    signal?: AbortSignal,
  ): Promise<PromMetadata> {
    const { data, error, response } = await send(() =>
      this.client.GET('/api/dash/v1/prom/metadata', {
        params: {
          query: {
            tenant,
            ...(req.metric === undefined ? {} : { metric: req.metric }),
            ...(req.limit === undefined ? {} : { limit: req.limit }),
          },
        },
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    if (data === undefined) throw queryError(response.status, error);
    return decoded(decodeMetadata, data);
  }

  async listAlertRules(req: RuleListRequest, signal?: AbortSignal): Promise<RulePage> {
    const query = {
      ...ruleFilterQuery(req),
      ...(req.cursor === undefined ? {} : { cursor: req.cursor }),
    };
    const list = await callRule(
      () =>
        this.client.GET('/api/dash/v1/alerting/rules', {
          params: { query },
          ...(signal === undefined ? {} : { signal }),
        }),
      200,
    );
    return { items: list.items, nextCursor: list.nextCursor ?? null, facets: list.facets };
  }

  async exportAlertRules(
    req: Omit<RuleListRequest, 'limit' | 'cursor'>,
    signal?: AbortSignal,
  ): Promise<string> {
    let r: Awaited<ReturnType<typeof this.exportRequest>>;
    try {
      r = await this.exportRequest(req, signal);
    } catch (e) {
      if (isAbort(e)) throw e;
      throw new ApiError('network', 'the BFF could not be reached');
    }
    // No rule matches: 200 with an empty body (which the client reads as no data).
    if (r.response.status === 200) return typeof r.data === 'string' ? r.data : '';
    if (r.response.status === 422) {
      const e = (r.error as Partial<ErrorEnvelope> | undefined)?.error;
      const hint = e?.hint ?? {};
      const reason = hint['reason'];
      const count = hint['count'];
      const max = reason === 'export.tooLarge' ? hint['maxBytes'] : hint['max'];
      if (
        e?.code === 'too_broad' &&
        (reason === 'export.tooMany' || reason === 'export.tooLarge') &&
        typeof count === 'number' &&
        typeof max === 'number'
      ) {
        throw new ExportTooBroadError(reason, count, max, e.message);
      }
    }
    // Every other answer as the rule routes map it (`callRule`): the body is the YAML text.
    return callRule(() => Promise.resolve(r), 200);
  }

  /** `GET …/alerting/rules/export` with the list's filters; the body read as text (#672). */
  private exportRequest(req: Omit<RuleListRequest, 'limit' | 'cursor'>, signal?: AbortSignal) {
    return this.client.GET('/api/dash/v1/alerting/rules/export', {
      params: { query: ruleFilterQuery(req) },
      parseAs: 'text',
      ...(signal === undefined ? {} : { signal }),
    });
  }

  async importAlertRules(
    yaml: string,
    opts: { readonly dryRun: true } | { readonly dryRun: false; readonly digest: string },
    signal?: AbortSignal,
  ): Promise<RuleImportReport> {
    let r: Awaited<ReturnType<typeof this.importRequest>>;
    try {
      r = await this.importRequest(yaml, opts, signal);
    } catch (e) {
      if (isAbort(e)) throw e;
      throw new ApiError('network', 'the BFF could not be reached');
    }
    const status = r.response.status;
    if (status !== 200) {
      const body = r.error as Partial<ErrorEnvelope & { report: RuleImportReport }> | undefined;
      const e = body?.error;
      const hint = e?.hint ?? {};
      const message = e?.message ?? `HTTP ${String(status)}`;
      const num = (k: string): number => {
        const v = hint[k];
        return typeof v === 'number' ? v : 0;
      };
      switch (`${String(status)} ${String(hint['reason'])}`) {
        case '409 importChanged':
          throw new ImportChangedError(message);
        case '422 import.refused':
          if (body?.report !== undefined) throw new ImportRefusedError(body.report, message);
          break;
        case '422 import.tooMany':
          throw new ImportTooBroadError('import.tooMany', num('count'), num('max'), message);
        case '413 import.tooLarge':
          throw new ImportTooBroadError('import.tooLarge', 0, num('maxBytes'), message);
        case '400 import.yaml.syntax':
          throw new ImportSyntaxError(num('document'), num('line'), message);
      }
    }
    // The report, or any other answer as the rule routes map it (`callRule`).
    return (await callRule(() => Promise.resolve(r), 200)) as RuleImportReport;
  }

  /** `POST …/alerting/rules/import`: the YAML as the raw body, the mode in the query (#682). */
  private importRequest(
    yaml: string,
    opts: { readonly dryRun: true } | { readonly dryRun: false; readonly digest: string },
    signal?: AbortSignal,
  ) {
    // Keys in sorted order: the request's search is canonical.
    const query = opts.dryRun
      ? { dryRun: 'true' as const }
      : { digest: opts.digest, dryRun: 'false' as const };
    return this.client.POST('/api/dash/v1/alerting/rules/import', {
      params: { query },
      body: yaml,
      bodySerializer: (b: string) => b,
      headers: { 'Content-Type': 'application/yaml' },
      ...(signal === undefined ? {} : { signal }),
    });
  }

  async ruleFilterOptions(
    field: RuleOptionField,
    q: string,
    cursor: string | null,
    signal?: AbortSignal,
  ): Promise<RuleFilterOptionPage> {
    // Keys in sorted order: the request's search is canonical.
    const query = {
      ...(cursor === null ? {} : { cursor }),
      field,
      ...(q === '' ? {} : { q }),
    };
    const page = await callRule(
      () =>
        this.client.GET('/api/dash/v1/alerting/rule-filter-options', {
          params: { query },
          ...(signal === undefined ? {} : { signal }),
        }),
      200,
    );
    return { items: page.items, next: page.next ?? null };
  }

  async getAlertRule(uid: string, signal?: AbortSignal): Promise<AlertRule> {
    const r = await callRule(
      () =>
        this.client.GET('/api/dash/v1/alerting/rules/{uid}', {
          params: { path: { uid } },
          ...(signal === undefined ? {} : { signal }),
        }),
      200,
    );
    return toRule(r);
  }

  async createAlertRule(
    spec: AlertRuleSpec,
    idempotencyKey?: string,
    opts?: { readonly paused?: true },
  ): Promise<CreatedAlertRule> {
    // Set inside the request (#629): the header of the 201 that answered it.
    const seen = { replayed: false };
    const r = await callRule(async () => {
      const res = await this.client.POST('/api/dash/v1/alerting/rules', {
        params: {
          // `?paused=true` (#627): the rule is created paused in the same write.
          ...(opts?.paused === true ? { query: { paused: 'true' as const } } : {}),
          ...(idempotencyKey === undefined
            ? {}
            : { header: { 'Idempotency-Key': idempotencyKey } }),
        },
        body: { spec: wireSpec(spec) },
      });
      seen.replayed = res.response.headers.get('Idempotent-Replayed') === 'true';
      return res;
    }, 201);
    return seen.replayed ? { ...toRule(r), replayed: true } : toRule(r);
  }

  async createAlertRules(
    specs: readonly AlertRuleSpec[],
    idempotencyKey: string,
  ): Promise<readonly CreatedAlertRule[]> {
    // Set inside the request (#527): the header of the 201 that answered it.
    const seen = { replayed: false };
    const r = await callRule(async () => {
      const res = await this.client.POST('/api/dash/v1/alerting/rules/batch', {
        params: { header: { 'Idempotency-Key': idempotencyKey } },
        body: { rules: specs.map((spec) => ({ spec: wireSpec(spec) })) },
      });
      seen.replayed = res.response.headers.get('Idempotent-Replayed') === 'true';
      return res;
    }, 201);
    return r.rules.map((x) => (seen.replayed ? { ...toRule(x), replayed: true } : toRule(x)));
  }

  async saveAlertRule(
    uid: string,
    etag: string,
    spec: AlertRuleSpec,
  ): Promise<{ readonly rule: AlertRule; readonly changed: boolean }> {
    const r = await callRule(
      () =>
        this.client.PUT('/api/dash/v1/alerting/rules/{uid}', {
          params: { path: { uid }, header: ifMatch(etag) },
          body: { spec: wireSpec(spec) },
        }),
      200,
    );
    return { rule: toRule(r.rule), changed: r.changed };
  }

  async deleteAlertRule(uid: string, etag: string): Promise<void> {
    await callRule(
      () =>
        this.client.DELETE('/api/dash/v1/alerting/rules/{uid}', {
          params: { path: { uid }, header: ifMatch(etag) },
        }),
      204,
      true,
    );
  }

  /**
   * `DELETE …/rules/{uid}/links/{board}/{panel}` (#530 §3.6): a null `etag` sends no If-Match;
   * 200 is the reader's save (`saved`, with the response's ETag), 204 a board-write-only detach
   * (`detached`); errors as the rule routes'.
   */
  async detachAlertRuleLink(
    uid: string,
    etag: string | null,
    board: string,
    panel: string,
  ): Promise<DetachOutcome> {
    const request = () =>
      this.client.DELETE('/api/dash/v1/alerting/rules/{uid}/links/{board}/{panel}', {
        params: {
          path: { uid, board, panel },
          ...(etag === null ? {} : { header: ifMatch(etag) }),
        },
      });
    let res: Awaited<ReturnType<typeof request>>;
    try {
      res = await request();
    } catch (e) {
      if (isAbort(e)) throw e;
      throw new ApiError('network', 'the BFF could not be reached');
    }
    // 204: detached by board write alone, no body.
    if (res.response.status === 204) return { kind: 'detached' };
    const r = await callRule(() => Promise.resolve(res), 200);
    if (r === undefined) throw new ApiError('unknown', 'the BFF sent no body');
    const rule = toRule(r.rule);
    const tag = (res.response.headers.get('ETag') ?? '').replace(/^"|"$/g, '');
    return { kind: 'saved', rule, changed: r.changed, etag: tag === '' ? rule.etag : tag };
  }

  /**
   * `GET …/rules/{uid}/links/{board}/{panel}/drift` (#579, #674 §3.2): the drift with the rule's
   * ETag from the response header (quotes stripped); errors as the rule routes'.
   */
  async getAlertRuleLinkDrift(
    uid: string,
    board: string,
    panel: string,
    signal?: AbortSignal,
  ): Promise<LinkDrift> {
    const seen = { etag: '' };
    const d = await callRule(async () => {
      const res = await this.client.GET(
        '/api/dash/v1/alerting/rules/{uid}/links/{board}/{panel}/drift',
        { params: { path: { uid, board, panel } }, ...(signal === undefined ? {} : { signal }) },
      );
      seen.etag = (res.response.headers.get('ETag') ?? '').replace(/^"|"$/g, '');
      return res;
    }, 200);
    return { ...d, etag: seen.etag };
  }

  /**
   * `POST …/rules/{uid}/links/{board}/{panel}/resync` (#674 §3.1) with `If-Match` and the
   * `expect` body; errors as the rule routes'.
   */
  async resyncAlertRuleLink(
    uid: string,
    etag: string,
    board: string,
    panel: string,
    expect: ResyncExpect,
  ): Promise<{ readonly rule: AlertRule; readonly changed: boolean }> {
    const r = await callRule(
      () =>
        this.client.POST('/api/dash/v1/alerting/rules/{uid}/links/{board}/{panel}/resync', {
          params: { path: { uid, board, panel }, header: ifMatch(etag) },
          body: { expect: { boardVersion: expect.boardVersion, panelHash: expect.panelHash } },
        }),
      200,
    );
    return { rule: toRule(r.rule), changed: r.changed };
  }

  /** `POST …/rules/{uid}/pause` (#616) with `If-Match`; errors as the rule routes'. */
  async pauseAlertRule(
    uid: string,
    etag: string,
  ): Promise<{ readonly rule: AlertRule; readonly changed: boolean }> {
    const r = await callRule(
      () =>
        this.client.POST('/api/dash/v1/alerting/rules/{uid}/pause', {
          params: { path: { uid }, header: ifMatch(etag) },
        }),
      200,
    );
    return { rule: toRule(r.rule), changed: r.changed };
  }

  /** `POST …/rules/{uid}/resume` (#616) with `If-Match`; errors as the rule routes'. */
  async resumeAlertRule(
    uid: string,
    etag: string,
  ): Promise<{ readonly rule: AlertRule; readonly changed: boolean }> {
    const r = await callRule(
      () =>
        this.client.POST('/api/dash/v1/alerting/rules/{uid}/resume', {
          params: { path: { uid }, header: ifMatch(etag) },
        }),
      200,
    );
    return { rule: toRule(r.rule), changed: r.changed };
  }

  /**
   * `POST …/rules/{uid}/links` (#579) with `If-Match` and the pin: 400 → `ApiError('invalid')`
   * with the `rule.pin.*` fields, 403 → `ForbiddenError`, 409 as a save's.
   */
  async pinAlertRuleLink(
    uid: string,
    etag: string,
    pin: AlertRulePin,
  ): Promise<{ readonly rule: AlertRule; readonly changed: boolean }> {
    const r = await callRule(
      () =>
        this.client.POST('/api/dash/v1/alerting/rules/{uid}/links', {
          params: { path: { uid }, header: ifMatch(etag) },
          body: pin,
        }),
      200,
    );
    return { rule: toRule(r.rule), changed: r.changed };
  }

  async listContactPoints(signal?: AbortSignal): Promise<ContactPointPage> {
    const list = await callRule(
      () =>
        this.client.GET(
          '/api/dash/v1/alerting/contact-points',
          signal === undefined ? {} : { signal },
        ),
      200,
    );
    return { items: list.items, truncated: list.truncated };
  }

  getContactPoint(uid: string, signal?: AbortSignal): Promise<ContactPoint> {
    return this.contacts.get(uid, signal);
  }

  createContactPoint(body: ContactPointBody): Promise<ContactPoint> {
    return this.contacts.create(body);
  }

  saveContactPoint(
    uid: string,
    etag: string,
    body: ContactPointBody,
  ): Promise<ContactPointSaveResult> {
    return this.contacts.save(uid, etag, body);
  }

  deleteContactPoint(uid: string, etag: string, confirm?: string): Promise<void> {
    return this.contacts.remove(uid, etag, confirm);
  }

  contactPointUsedBy(
    uid: string,
    signal?: AbortSignal,
    purpose?: 'delete',
  ): Promise<ContactPointUsedBy> {
    return this.contacts.usedBy(uid, signal, purpose);
  }

  testIntegration(
    uid: string,
    integration: string,
    signal?: AbortSignal,
  ): Promise<ContactPointTestResult> {
    return this.contacts.test(uid, integration, signal);
  }

  moveRole(uid: string, role: ContactPointRole, from: string): Promise<ContactPointSaveResult> {
    return this.contacts.moveRole(uid, role, from);
  }

  alertingStatus(signal?: AbortSignal): Promise<AlertingStatus> {
    return this.contacts.status(signal);
  }

  getPolicy(signal?: AbortSignal): Promise<NotificationPolicy> {
    return this.routing.get(signal);
  }

  savePolicy(etag: string, tree: PolicyTree): Promise<PolicySaveResult> {
    return this.routing.save(etag, tree);
  }

  importPolicy(yaml: string, signal?: AbortSignal): Promise<PolicyImport> {
    return this.routing.import(yaml, signal);
  }

  exportPolicy(): Promise<string> {
    return this.routing.export();
  }

  routingDestinations(
    req: RoutingDestinationsRequest,
    signal?: AbortSignal,
  ): Promise<RoutingDestinations> {
    return this.routing.destinations(req, signal);
  }

  simulateRouting(req: RoutingSimulateRequest, signal?: AbortSignal): Promise<RoutingSimulation> {
    return this.routing.simulate(req, signal);
  }

  listAlertEvents(
    q: AlertEventQuery,
    prior?: AlertEventPage,
    signal?: AbortSignal,
  ): Promise<AlertEventPage> {
    return listEvents(this.client, q, prior, signal);
  }

  getAlertEvent(
    ref: AlertEventRef,
    prior?: AlertEventDetail,
    signal?: AbortSignal,
  ): Promise<AlertEventDetail> {
    return getEvent(this.client, ref, prior, signal);
  }

  listAlertEventMessages(
    ref: AlertEventRef,
    page: { readonly limit: number; readonly cursor?: string },
    signal?: AbortSignal,
  ): Promise<AlertEventMessages> {
    return eventMessages(this.client, ref, page, signal);
  }

  async getAlertEventSeries(
    ref: AlertEventRef,
    w: { readonly from: number; readonly to: number },
    signal?: AbortSignal,
  ): Promise<RulePreview> {
    return decoded(decodeRulePreview, await eventSeries(this.client, ref, w, signal));
  }

  setAlertAck(
    ref: Pick<AlertEventRef, 'rule' | 'instance'>,
    since: number,
    acked: boolean,
  ): Promise<void> {
    return setAck(this.client, ref, since, acked);
  }

  /** `POST …/alerting/rules/preview` (#528 §3.6): errors as the rule routes'; 200 decoded. */
  async previewAlertRule(
    body: { readonly draft: PreviewDraft; readonly from: number; readonly to: number },
    signal?: AbortSignal,
  ): Promise<RulePreview> {
    const data = await callRule(
      () =>
        this.client.POST('/api/dash/v1/alerting/rules/preview', {
          body: body as unknown as components['schemas']['AlertRulePreviewRequest'],
          ...(signal === undefined ? {} : { signal }),
        }),
      200,
    );
    return decoded(decodeRulePreview, data);
  }

  /**
   * `GET …/alerting/boards/{uid}/overlays` (#526 §3.1): `prior`'s ETag goes as `If-None-Match`, and
   * a 304 resolves to `prior` itself (the cache commits nothing); errors as the rule routes'.
   */
  async getBoardAlertOverlays(
    uid: string,
    w: { readonly fromMs: number; readonly toMs: number },
    prior?: BoardAlertOverlays,
    signal?: AbortSignal,
  ): Promise<BoardAlertOverlays> {
    const etag = prior?.etag ?? null;
    const r = await send(() =>
      this.client.GET('/api/dash/v1/alerting/boards/{uid}/overlays', {
        params: {
          path: { uid },
          query: { from: w.fromMs, to: w.toMs },
          ...(etag === null ? {} : { header: { 'If-None-Match': etag } }),
        },
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    return overlaysAnswer(r, prior);
  }

  /**
   * `GET …/alerting/explore/overlays` (#647 §3.1): the hashes as repeated `hash` in order, `prior`'s
   * ETag as `If-None-Match`, and a 304 resolves to `prior` itself; errors as the board read's.
   */
  async getExploreAlertOverlays(
    tenant: string,
    hashes: readonly string[],
    w: { readonly fromMs: number; readonly toMs: number },
    prior?: ExploreAlertOverlays,
    signal?: AbortSignal,
  ): Promise<ExploreAlertOverlays> {
    const etag = prior?.etag ?? null;
    const r = await send(() =>
      this.client.GET('/api/dash/v1/alerting/explore/overlays', {
        params: {
          query: { tenant, hash: [...hashes], from: w.fromMs, to: w.toMs },
          ...(etag === null ? {} : { header: { 'If-None-Match': etag } }),
        },
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    return overlaysAnswer(r, prior);
  }

  /**
   * `POST …/alerting/backtest` (#578 §3.3): `X-Pulsus-Ticks: 0` is checked before any decode
   * (the chunk holds no tick: `{ticks: 0}`, whatever the Accept); otherwise the body decodes as
   * `queryRange`'s (DSF with a range decoder, a declined body retried once as JSON). Errors as the
   * rule routes'.
   */
  backtestChunk(body: BacktestChunkRequest, signal?: AbortSignal): Promise<BacktestChunk> {
    return this.backtestChunkWith(body, signal, rangeDecoder());
  }

  private async backtestChunkWith(
    body: BacktestChunkRequest,
    signal: AbortSignal | undefined,
    decoder: RangeDecoder | null,
  ): Promise<BacktestChunk> {
    const r = await send(() =>
      this.client.POST(BACKTEST_ROUTE, {
        body: body as unknown as components['schemas']['AlertBacktestRequest'],
        parseAs: 'stream',
        ...(decoder === null ? {} : { headers: { Accept: DSF_ACCEPT } }),
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    if (r.data === undefined || r.data === null) {
      // A read's 504 is a timeout; for a save (`ruleError`) it leaves the outcome unknown.
      if (r.response.status === 504) {
        throw new ApiError('timeout', messageOf(r.error, r.response.status));
      }
      throw ruleError(r.response, r.error);
    }
    const stream = r.data as unknown as ReadableStream<Uint8Array>;
    if (r.response.headers.get('X-Pulsus-Ticks') === '0') {
      await stream.cancel().catch(() => undefined);
      return { ticks: 0 };
    }
    if (decoder === null) return scoped(decoded(decodeRange, await jsonOf(stream)), r.response);
    return this.rangeBodyOf(
      stream,
      r.response,
      decoder,
      signal,
      () => this.backtestChunkWith(body, signal, null),
      BACKTEST_ROUTE,
    );
  }

  /** `POST …/alerting/backtest/context` (#578 §3.3): errors as the rule routes'. */
  async backtestContext(
    body: BacktestContextRequest,
    signal?: AbortSignal,
  ): Promise<BacktestContext> {
    const data = await callRule(
      () =>
        this.client.POST('/api/dash/v1/alerting/backtest/context', {
          body: body as unknown as components['schemas']['AlertBacktestContextRequest'],
          ...(signal === undefined ? {} : { signal }),
        }),
      200,
    );
    const h = data.history;
    return {
      groups: data.groups,
      seriesGroups: data.seriesGroups,
      policyVersion: data.policyVersion,
      history: h.available
        ? { available: true, truncated: h.truncated === true, incidents: h.incidents ?? [] }
        : { available: false },
    };
  }

  async previewNotification(
    req: AlertNotificationPreviewRequest,
    signal?: AbortSignal,
  ): Promise<AlertNotificationPreview> {
    let r: Result<AlertNotificationPreview>;
    try {
      r = await this.client.POST('/api/dash/v1/alerting/preview', {
        body: req,
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (e) {
      if (isAbort(e)) throw e;
      throw new ApiError('network', 'the BFF could not be reached');
    }
    if (r.response.status === 200 && r.data !== undefined) return r.data;
    if (r.response.status === 404) {
      // The reason a past notification cannot be previewed (notification_expired, …) is kept.
      const hint = (r.error as Partial<ErrorEnvelope> | undefined)?.error?.hint;
      return Promise.reject(
        new ApiError(
          'notFound',
          messageOf(r.error, 404),
          hint === undefined ? {} : { detail: { hint } },
        ),
      );
    }
    throw ruleError(r.response, r.error);
  }

  async listAlertNotifications(
    uid: string,
    q: { readonly from: number; readonly to: number; readonly limit?: number },
    signal?: AbortSignal,
  ): Promise<AlertNotificationPage> {
    return callRule(
      () =>
        this.client.GET('/api/dash/v1/alerting/rules/{uid}/notifications', {
          params: { path: { uid }, query: { from: q.from, to: q.to, limit: q.limit ?? 200 } },
          ...(signal === undefined ? {} : { signal }),
        }),
      200,
    );
  }
}

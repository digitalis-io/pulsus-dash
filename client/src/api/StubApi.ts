/**
 * In-repo stub of the BFF API (ADR-0014 §6): seeded data, no network. Boards are kept in memory for
 * the page's lifetime and behave as the boards API does (plan #61 Part B §3.4): one organisation
 * list for every tenant, etags, conflicts, no-op saves and field errors. Starred and Recent mirror the
 * BFF's per-user lists (plan #61 Part C §3.3, Appendix C-A §A.13): one list for every tenant, kept in
 * `localStorage`:
 *
 * - `pulsus-dash.stub.starred`: a JSON array of uids in starring order; absent → `["b-1"]`, not a
 *   string array → `[]`. Listed by title (case-folded), then uid.
 * - `pulsus-dash.stub.recent`: a JSON array of `{"uid", "at"}`, newest first, at most 200; any
 *   element of another shape → `[]`. A view keeps the greater `at` (no clamp); on an equal `at` the
 *   later write comes first. Listed in stored order, the first `limit` (default `RECENT_LIMIT`).
 *
 * The boards list filters as the BFF (plan #216 Part 1 §4.2): `q` matches when the ASCII-lower title
 * contains the ASCII-lower `q` or the ASCII-lower `q` equals a tag, `tag` when it equals a tag, both
 * must hold; the item tags are `spec.tags` (or `[]`), `applied` is the filter and `tagsStale` 0. Each
 * list's `truncated` is computed before it is cut, as the BFF's: boards over 1 000, starred over 200,
 * recent over the limit.
 *
 * Both lists drop uids that are no longer boards, as the server's join does.
 *
 * Test hooks: if `localStorage['pulsus-dash.stub.failSession']` is a positive integer n,
 * `getSession` rejects with `ApiError('network')` and stores n − 1. `pulsus-dash.stub.failSignOut`
 * does the same for `signOut`, `pulsus-dash.stub.failSave` for `saveBoard`,
 * `pulsus-dash.stub.failStar` for `setStarred` (nothing is changed), and
 * `pulsus-dash.stub.conflictSave` makes `saveBoard` reject with `BoardConflictError` after moving
 * the head on by one version, as if another user had saved the same spec. For `queryRange` and
 * `queryInstant` (#90, plan #64 §3.10): `pulsus-dash.stub.queryDelayMs`, a positive integer n,
 * waits n ms before the call is planned (an abort clears the timer and rejects with `AbortError`;
 * read on every call, never consumed); `pulsus-dash.stub.failQuery`, a JSON object
 * `{ query, times }`, fails the next `times` calls for exactly that query text, after the delay
 * (never a prefetch, which could otherwise take the failure meant for the run, #768); and every call
 * leaves a `stub:query` performance mark with `{ kind: 'range' | 'instant', query }` (the raw request
 * text), and `prefetch: true` on the range store's prefetches (`priority: 'low'`). `pulsus-dash.stub.valueScale`, a
 * positive finite number, multiplies every value the queries make up (read on every call, never
 * consumed; `e2e:chart-refresh` changes a fixed range's answer with it). `pulsus-dash.stub.boards`, a JSON
 * array of `{ uid, title, updatedAt, spec }`, adds those boards to the seed when the stub is made
 * (plan #198 Part 3b: `bench:text-widget-render`'s board); an entry whose spec fails the save's
 * rules, or whose uid is taken, is skipped, and anything but an array adds none.
 * `pulsus-dash.stub.folders`, `{ folders: [{ uid, title, parent }], boards: { uid: folder } }`, puts
 * those board folders in the seed (#877; `parent` and `folder` take `root` and `personal`, and
 * `private: true` answers as once people sign in, #879); `pulsus-dash.stub.failTree`, a count, fails `getBoardTree`.
 * `pulsus-dash.stub.rules`, a JSON array of alert rule specs, creates those rules when the rule
 * store first loads (#529: `bench:inp-rooms`'s Rules room); a spec a save refuses is skipped, and
 * anything but an array adds none. `pulsus-dash.stub.ruleStates`, an array beside it, says what each was found in
 * (`StubRuleState`) and what manages it (`managedBy`). `pulsus-dash.stub.silences`, a JSON array of `StubSilenceSeed`, puts those silences there.
 * `pulsus-dash.stub.newAlerts`, a number, has so many alerts begin in the history, read on every call.
 * `pulsus-dash.stub.contactPoints`, `{ points, used }` as `StubContacts.reset` takes them, and `pulsus-dash.stub.policy`, a
 * `PolicyTree`, take the place of the one contact point and of the routes.
 * HTTP builds compile these hooks out.
 */
import { SIDES, sidesAt, sumAt } from '../vis/sides';
import { checkBoardSpec, canonicalJson } from '../boards/spec';
import type { StubImports } from './stub/imports';
import type { StubContacts } from './stub/contacts';
import type { StubAudit } from './stub/audit';
import type { StubTokens } from './stub/tokens';
import type { StubSilences, StubSilenceSeed } from './stub/silences';
import type { StubUsers } from './stub/users';
import type { BoardReturn, BoardReturned, DeletedBoard } from './boardHistory';
import type { StubBoardHistory, StubEntry, StubPlace } from './stub/boardHistory';
import type { StubSavedQueries } from './stub/savedQueries';
import type { StubEvents } from './stub/events';
import type { StubRouting } from './stub/routing';
import type { StubRuleState, StubRules } from './stub/rules';
import type { StubLinkedRule } from './stub/overlays';
import type { BoardHead } from '../alerts/links/state';
import { readStubFolders, StubFolders, type AskMove } from './stub/folders';
import { stubBacktestChunk, stubBacktestContext } from './stub/backtest';
import type { Api } from './Api';
import { RECENT_LIMIT } from '../boards/queries';
import {
  defaultSeed,
  defaultStarred,
  STUB_LOG_LABEL_VALUES,
  STUB_LOG_LABELS,
  STUB_PROM_LABEL_VALUES,
  STUB_PROM_LABELS,
  STUB_PROM_METADATA,
  STUB_PROM_METRIC_NAMES,
  STUB_SCOPE,
} from './stubData';
import type { LogFieldsApi } from './logFields';
import type { PromBrowseApi } from './promBrowse';
import type { TracesApi } from './traces';
import type {
  Completeness,
  InstantResult,
  LogqlPlannedQuery,
  LogsResult,
  PlannedQuery,
  PlannedTop,
  PromMetadata,
  PromSeriesSet,
  PromValues,
  RangeResult,
  VolumeResult,
} from '../data/decode';
import type { SeriesFrame } from '../data/frames';
import { LOG_LEVELS, type LogFrame } from '../data/logFrame';
import { logGrid, promGrid, promGridAt } from '../data/step';
import { keyHash } from '../dev/keyHash';
import { synthLineValue } from '../dev/synth';
import type { MetricTypes, PlanInputs, StubPlanError } from './stub/plan';
import type { LogsPlanInputs, LogsStubPlanError } from './stub/logsPlan';
import { anyStructured, loadMirror, mirrorLoaded } from './stub/varsCore';
import {
  ApiError,
  BoardConflictError,
  type Board,
  type AnnotationList,
  type BoardPage,
  type BoardRef,
  type RefPage,
  type BoardSpec,
  type BoardTree,
  type DataSourceStatus,
  type Folder,
  type FolderChange,
  type FolderDeleted,
  ROOT_FOLDER,
  type InstantRequest,
  type LabelFilter,
  type LogMatchRequest,
  type LogsRequest,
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
  AlertNotificationPage,
  AlertNotificationPreview,
  AlertNotificationPreviewRequest,
  AlertRule,
  AlertRulePin,
  BacktestChunk,
  BacktestChunkRequest,
  BacktestContext,
  BacktestContextRequest,
  CreatedAlertRule,
  DetachOutcome,
  LinkDrift,
  ResyncExpect,
  AlertRuleOverlay,
  AlertEventDetail,
  AlertEventMessages,
  AlertEventPage,
  AlertEventQuery,
  AlertEventRef,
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

/** A seeded board; the stub serves it as version 1, etag `"1"`. */
export interface StubBoard {
  uid: string;
  title: string;
  /** Set: its version, with the made-up past of `stub/boardHistory.ts`. */
  version?: number;
  /** ISO-8601 UTC. */
  updatedAt: string;
  spec: BoardSpec;
}

export interface StubSeed {
  session: Session;
  boards: StubBoard[];
}

export const STUB_STARRED_KEY = 'pulsus-dash.stub.starred';
export const STUB_RECENT_KEY = 'pulsus-dash.stub.recent';
/** The most views the stub keeps, as the server does. */
const RECENT_KEEP = 200;

interface RecentEntry {
  uid: string;
  at: number;
}

function isRecentEntry(x: unknown): x is RecentEntry {
  if (typeof x !== 'object' || x === null) return false;
  const e = x as Record<string, unknown>;
  return typeof e['uid'] === 'string' && typeof e['at'] === 'number';
}

function parseJson(raw: string | null): unknown {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
export const STUB_FAIL_SESSION_KEY = 'pulsus-dash.stub.failSession';
export const STUB_FAIL_SIGN_OUT_KEY = 'pulsus-dash.stub.failSignOut';
export const STUB_FAIL_SAVE_KEY = 'pulsus-dash.stub.failSave';
export const STUB_CONFLICT_SAVE_KEY = 'pulsus-dash.stub.conflictSave';
export const STUB_FAIL_STAR_KEY = 'pulsus-dash.stub.failStar';
export const STUB_QUERY_DELAY_KEY = 'pulsus-dash.stub.queryDelayMs';
export const STUB_FAIL_QUERY_KEY = 'pulsus-dash.stub.failQuery';
export const STUB_BOARDS_KEY = 'pulsus-dash.stub.boards';
export const STUB_FOLDERS_KEY = 'pulsus-dash.stub.folders';
export const STUB_FAIL_TREE_KEY = 'pulsus-dash.stub.failTree';
export const STUB_RULES_KEY = 'pulsus-dash.stub.rules';
export const STUB_RULE_STATES_KEY = 'pulsus-dash.stub.ruleStates';
export const STUB_NEW_ALERTS_KEY = 'pulsus-dash.stub.newAlerts';
export const STUB_CONTACT_POINTS_KEY = 'pulsus-dash.stub.contactPoints';
export const STUB_POLICY_KEY = 'pulsus-dash.stub.policy';
export const STUB_SILENCES_KEY = 'pulsus-dash.stub.silences';
export const STUB_VALUE_SCALE_KEY = 'pulsus-dash.stub.valueScale';

/** The most boards `listBoards` and the most starred boards `listStarred` return (as the BFF). */
const MAX_LISTED_BOARDS = 1000;
const MAX_LISTED_STARRED = 200;

/** ASCII-only lower case (the board search's folding). */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Consumes one failure from a test-hook counter; true when the call should fail. */
function failOnce(key: string): boolean {
  const n = Number(read(key) ?? '0');
  if (!Number.isInteger(n) || n <= 0) return false;
  write(key, String(n - 1));
  return true;
}

/** Consumes one failure of the `failQuery` hook; true when a call for `query` should fail. */
function failQueryOnce(query: string): boolean {
  const raw = read(STUB_FAIL_QUERY_KEY);
  if (raw === null) return false;
  let hook: unknown;
  try {
    hook = JSON.parse(raw);
  } catch {
    return false;
  }
  if (typeof hook !== 'object' || hook === null) return false;
  const { query: named, times } = hook as { query?: unknown; times?: unknown };
  if (named !== query || typeof times !== 'number' || !Number.isInteger(times) || times <= 0) {
    return false;
  }
  write(STUB_FAIL_QUERY_KEY, JSON.stringify({ query, times: times - 1 }));
  return true;
}

/** The value scale of the test hook: a positive finite number, else 1. */
function valueScale(): number {
  const n = Number(read(STUB_VALUE_SCALE_KEY) ?? '');
  return Number.isFinite(n) && n > 0 ? n : 1;
}

/** The query delay of the test hook, in ms; null for none. */
function queryDelayMs(): number | null {
  const n = Number(read(STUB_QUERY_DELAY_KEY) ?? '');
  return Number.isInteger(n) && n > 0 ? n : null;
}

const aborted = (): DOMException => new DOMException('The operation was aborted.', 'AbortError');

/** Resolves after `ms`; an abort of `signal` clears the timer and rejects with `AbortError`. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(aborted());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(aborted());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

function read(key: string): string | null {
  try {
    return storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    storage()?.setItem(key, value);
  } catch {
    // Storage unavailable: the stub keeps working without persistence.
  }
}

function isStubBoard(x: unknown): x is StubBoard {
  if (typeof x !== 'object' || x === null) return false;
  const b = x as Record<string, unknown>;
  return (
    typeof b['uid'] === 'string' &&
    typeof b['title'] === 'string' &&
    typeof b['updatedAt'] === 'string' &&
    typeof b['spec'] === 'object' &&
    b['spec'] !== null
  );
}

/** The valid boards of `pulsus-dash.stub.boards` whose uids `seeded` does not hold. */
function extraBoards(seeded: readonly StubBoard[]): StubBoard[] {
  // HTTP builds hold no StubApi since #752 (`createApi` and the ApiContext default test the build
  // constant); the static condition stays as a second guard that production never reads stub
  // storage.
  if (import.meta.env.VITE_API_MODE === 'http') return [];
  const raw = parseJson(read(STUB_BOARDS_KEY));
  if (!Array.isArray(raw)) return [];
  const uids = new Set(seeded.map((b) => b.uid));
  const out: StubBoard[] = [];
  for (const x of raw as unknown[]) {
    if (!isStubBoard(x) || uids.has(x.uid) || checkBoardSpec(x.spec).length > 0) continue;
    uids.add(x.uid);
    out.push(x);
  }
  return out;
}

/** The levels of the stub log streams `stub-0`, `stub-1` and `stub-2`. */
const STUB_LEVELS = ['info', 'warn', 'error'] as const;

/** Stub frames have no upstream, so nothing is truncated or cached. */
const EMPTY_COMPLETENESS: Completeness = {
  truncated: false,
  warnings: [],
  infos: [],
  queryId: null,
  dataAgeMs: null,
  readCache: null,
  readCacheThroughMs: null,
};

/**
 * The series that match every label filter (#193): the stub plans no matcher, so it keeps the
 * series the server's equality matchers would (a missing label never equals a value).
 */
function matching<T extends { readonly labels: Readonly<Record<string, string>> }>(
  series: T[],
  filters: readonly LabelFilter[] | undefined,
): T[] {
  if (filters === undefined || filters.length === 0) return series;
  return series.filter((s) => filters.every((f) => s.labels[f.key] === f.value));
}

/**
 * A ratio of two whole sums (`sum(…) / sum(…)`, b-1's Error ratio) is one series, as a backend
 * answers it: a stat of it is one tile (#174).
 */
/** Three synthetic series `stub_metric{series="0|1|2"}` at the given timestamps (one for a ratio). */
const RATIO_OF_SUMS = /^\s*sum\s*\((?:(?!\bby\b).)*\)\s*\/\s*sum\s*\((?:(?!\bby\b).)*\)\s*$/su;

function stubSeries(timestamps: Float64Array, query = ''): SeriesFrame[] {
  const k = valueScale();
  return (RATIO_OF_SUMS.test(query) ? [0] : [0, 1, 2]).map((j) => {
    const labels = { __name__: 'stub_metric', series: String(j) };
    return {
      key: keyHash(labels),
      labels,
      timestamps,
      values: timestamps.map((t) => k * synthLineValue(62, j, t, 100, 40)),
    };
  });
}

/** What a text with `stub_wide` answers, more series than a page shows at once, unless it puts them together. */
function stubWide(timestamps: Float64Array): SeriesFrame[] {
  const k = valueScale();
  return Array.from({ length: 412 }, (_, j) => {
    const labels = { __name__: 'stub_wide', pod: `pod-${String(j)}` };
    const values = timestamps.map((t) => k * (j + synthLineValue(62, j, t, 100, 40)));
    return { key: keyHash(labels), labels, timestamps, values };
  });
}
/** What a text with `stub_labels` answers: series with many labels, long ones among them. */
function stubLabels(timestamps: Float64Array): SeriesFrame[] {
  return stubSeries(timestamps).map((s, j) => {
    const long = (k: number): string =>
      `value-${String(k)}-of-a-long-label-`.repeat(3).slice(0, 62);
    const labels: Record<string, string> = {
      __name__: 'stub_labels',
      // Only the last letter tells them apart.
      pod: `payments-checkout-service-production-eu-west-1-7d9f8b6c5-x2k9${String(j)}`,
      namespace: 'shop',
      id: `/runtime.slice/${'0123456789abcdef'.repeat(4)}.scope`,
      ...Object.fromEntries(
        Array.from({ length: 30 }, (_, k) => [
          `app_kubernetes_io_part_${String(k).padStart(2, '0')}`,
          long(k),
        ]),
      ),
    };
    return { ...s, labels, key: keyHash(labels) };
  });
}
const isWide = (query: string): boolean =>
  /\bstub_wide\b/.test(query) && !/\b(?:sum|avg)\s*\(/.test(query);

/** The highest of `all`, as the server cuts an answer (T07-043), or those asked for by their keys. */
function cutSeries(
  all: readonly SeriesFrame[],
  top: RangeRequest['top'],
): { readonly series: readonly SeriesFrame[]; readonly top?: PlannedTop } {
  if (top === undefined) return { series: all };
  const { k, by, keep, rest } = top;
  if (keep !== undefined) return { series: all.filter((s) => keep.includes(s.key)) };
  if (rest === 'range') {
    const { timestamps, values } = sidesAt(all);
    return {
      series: SIDES.map((range) => {
        const labels = { range };
        return { key: keyHash(labels), labels, timestamps, values: values[range] };
      }),
      top: { k, by, series: all.length, partial: false, rest },
    };
  }
  if (all.length <= k) return { series: all };
  const of = (s: SeriesFrame): number => {
    if (by === 'last') return s.values.at(-1) ?? 0;
    const sorted = s.values.toSorted();
    if (by !== 'mean')
      return sorted[Math.floor((by === 'max' ? 1 : 0.95) * (sorted.length - 1))] ?? 0;
    return sorted.reduce((a, b) => a + b, 0) / sorted.length;
  };
  const kept = new Set(all.toSorted((a, b) => of(b) - of(a)).slice(0, k));
  const { timestamps, values } = sumAt(all.filter((s) => !kept.has(s)));
  return {
    series: [
      ...all.filter((s) => kept.has(s)),
      ...(rest === 'sum' ? [{ key: keyHash({}), labels: {}, timestamps, values }] : []),
    ],
    top: { k, by, series: all.length, partial: false, ...(rest === 'sum' ? { rest } : {}) },
  };
}

/** The `le` bounds of `stubBuckets`. */
const BUCKET_BOUNDS = [
  '0.005',
  '0.01',
  '0.025',
  '0.05',
  '0.1',
  '0.25',
  '0.5',
  '1',
  '2.5',
  '5',
  '10',
  '+Inf',
];

/**
 * Twelve cumulative buckets `stub_bucket{le}` (plan #64 §3.10): bucket `k` at `t` is
 * `(k + 1) × synthLineValue(62, 0, t, 100, 40) / 12`, non-decreasing in `le`.
 */
function stubBuckets(timestamps: Float64Array): SeriesFrame[] {
  const scale = valueScale();
  return BUCKET_BOUNDS.map((le, k) => {
    const labels = { __name__: 'stub_bucket', le };
    return {
      key: keyHash(labels),
      labels,
      timestamps,
      values: timestamps.map((t) => (scale * (k + 1) * synthLineValue(62, 0, t, 100, 40)) / 12),
    };
  });
}

/** The truncation warning the stub gives a `topk(1000` query (plan #64 A.3). */
const TRUNCATED_WARNING = 'results truncated due to limit';

/** Leaves the `stub:query` mark, waits the hook's delay, then fails the call if the hook says so. */
async function queryHooks(
  kind: 'range' | 'instant',
  query: string,
  prefetch: boolean,
  signal?: AbortSignal,
): Promise<void> {
  try {
    performance.mark('stub:query', {
      detail: { kind, query, ...(prefetch ? { prefetch } : {}) },
    });
  } catch {
    // The User Timing API is optional: the stub does not depend on it.
  }
  const delay = queryDelayMs();
  if (delay !== null) await sleep(delay, signal);
  if (!prefetch && failQueryOnce(query)) throw new ApiError('network', 'stub: query failed');
}

/** The server's metadata read: the route's maximum (plan #112 §3.2). */
const METADATA_LIMIT = 10_000;
/** How long a plan waits for metric types before it degrades (plan #112 §4.5). */
const TYPES_WAIT_MS = 2_000;

type Planners = typeof import('./stub/planners');
let planners: Planners | null = null;
let loadingPlanners: Promise<Planners> | null = null;

/**
 * The planner mirror, loaded on demand (#289: it is not in the initial chunk); every `StubApi`
 * starts loading it, so a query rarely waits.
 */
function loadPlanners(): Promise<Planners> {
  loadingPlanners ??= import('./stub/planners').then((m) => (planners = m));
  return loadingPlanners;
}

/** The loaded planner mirror (every planning path loads it first). */
function loadedPlanners(): Planners {
  if (planners === null) throw new Error('stub: the planner mirror is not loaded');
  return planners;
}

function completeness(warn: boolean): Completeness {
  return warn
    ? { ...EMPTY_COMPLETENESS, warnings: [loadedPlanners().WARN_TYPES_UNAVAILABLE] }
    : EMPTY_COMPLETENESS;
}

/** `p`, or a rejection after `ms`. */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('stub: metric types not ready'));
    }, ms);
  });
  return Promise.race([p, late]).finally(() => {
    clearTimeout(timer);
  });
}

/** The gateway's 400 virtual_unsupported, as HttpApi maps it (A.11). */
function reservedRefusal(name: string, planned?: PlannedQuery | LogqlPlannedQuery): ApiError {
  return new ApiError(
    'queryInvalid',
    `${name} is a reserved Pulsus Dash name and is not supported yet (it may appear only inside a string)`,
    { detail: { hint: { reserved: name }, ...(planned === undefined ? {} : { planned }) } },
  );
}

/** What HttpApi's `queryError` gives for the gateway's body of a planning refusal (A.11). */
function toApiError(e: StubPlanError | LogsStubPlanError): ApiError {
  if (e.status === 413) {
    return new ApiError('queryTooLong', e.message, {
      detail: {
        ...(e.hint === undefined ? {} : { hint: e.hint }),
        ...(e.planned === undefined ? {} : { planned: e.planned }),
      },
    });
  }
  const pointer = e.fields[0]?.pointer ?? '';
  if (pointer === '/query') {
    // Row 9b (plan #121): the position of a top-level '#', as HttpApi reads hint.position.
    const position =
      e.hint !== undefined && 'position' in e.hint ? e.hint.position.offset : undefined;
    return new ApiError('queryInvalid', e.message, {
      detail: position === undefined ? {} : { position },
    });
  }
  return new ApiError('invalid', e.message, { fields: e.fields });
}

function settle<T>(value: () => T, signal?: AbortSignal): Promise<T> {
  return Promise.resolve().then(() => {
    if (signal?.aborted === true)
      throw new DOMException('The operation was aborted.', 'AbortError');
    return value();
  });
}

export class StubApi implements Api {
  private readonly seed: StubSeed;
  private readonly boards: Board[];
  private readonly folders: StubFolders;
  private readonly now: () => number;
  private rulesStore: Promise<StubRules> | null = null;
  private imports: Promise<StubImports> | null = null;
  private contactsStore: Promise<StubContacts> | null = null;
  private usersStore: Promise<StubUsers> | null = null;
  private auditStore: Promise<StubAudit> | null = null;
  private silencesStore: Promise<StubSilences> | null = null;
  private savedQueriesStore: Promise<StubSavedQueries> | null = null;
  private routingStore: Promise<StubRouting> | null = null;
  private eventsStore: Promise<StubEvents> | null = null;
  private historyStore: Promise<StubBoardHistory> | null = null;
  /** What happened to the boards since the page was opened, oldest first. */
  private readonly journal: StubEntry[] = [];
  /** Deleted boards: a link to one is unlinked `boardDeleted` (#674). */
  private readonly deletedBoards = new Map<string, Board>();
  /** Where each was, and when it went. `way`: the titles then. */
  private readonly graves = new Map<string, { folder: string; way: string[]; at: string }>();

  constructor(seed: StubSeed = defaultSeed, now: () => number = Date.now) {
    void loadPlanners();
    this.seed = structuredClone(seed);
    this.seed.boards.push(...extraBoards(this.seed.boards));
    this.now = now;
    this.folders = new StubFolders(readStubFolders(parseJson(read(STUB_FOLDERS_KEY))));
    this.boards = this.seed.boards.map((b) => ({
      uid: b.uid,
      title: b.title,
      version: b.version ?? 1,
      updatedAt: b.updatedAt,
      updatedBy: this.seed.session.user.name,
      etag: '1',
      spec: b.spec,
    }));
  }

  getSession(signal?: AbortSignal): Promise<Session> {
    return settle(() => {
      if (failOnce(STUB_FAIL_SESSION_KEY)) {
        throw new ApiError('network', 'stub: session request failed');
      }
      return structuredClone(this.seed.session);
    }, signal);
  }

  /** The stub has no annotations (plan #64 Part C §3.5). */
  listAnnotations(
    tenant: string,
    _window: { fromMs: number; toMs: number },
    signal?: AbortSignal,
  ): Promise<AnnotationList> {
    return settle(() => {
      this.checkTenant(tenant);
      return { items: [], truncated: false, applied: {}, next: null, orgWideHidden: 0 };
    }, signal);
  }

  /** Most recently updated first, as the BFF lists them, filtered as the BFF (see above). */
  listBoards(
    tenant: string,
    signal?: AbortSignal,
    f?: { readonly q?: string; readonly tag?: string },
  ): Promise<BoardPage> {
    return settle(() => {
      this.checkTenant(tenant);
      const q = f?.q !== undefined && f.q !== '' ? f.q : undefined;
      const tag = f?.tag;
      const folded = q === undefined ? '' : asciiLower(q);
      const matching = [...this.boards]
        .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
        .map((b) => ({
          uid: b.uid,
          title: b.title,
          version: b.version,
          updatedAt: b.updatedAt,
          updatedBy: b.updatedBy,
          tags: [...(b.spec.tags ?? [])],
          ...this.personal(b.uid),
        }))
        .filter(
          (b) =>
            (q === undefined || asciiLower(b.title).includes(folded) || b.tags.includes(folded)) &&
            (tag === undefined || b.tags.includes(tag)),
        );
      return {
        items: matching.slice(0, MAX_LISTED_BOARDS),
        truncated: matching.length > MAX_LISTED_BOARDS,
        applied: { ...(q === undefined ? {} : { q }), ...(tag === undefined ? {} : { tag }) },
        tagsStale: 0,
      };
    }, signal);
  }

  getBoard(tenant: string, uid: string, signal?: AbortSignal): Promise<Board> {
    return settle(() => structuredClone(this.find(tenant, uid)), signal);
  }

  createBoard(tenant: string, spec: BoardSpec, folder = ROOT_FOLDER): Promise<Board> {
    return settle(() => {
      this.checkTenant(tenant);
      this.check(spec);
      this.folders.checkBoardFolder(folder);
      const n = Math.max(
        0,
        ...this.boards
          .map((b) => /^b-(\d+)$/.exec(b.uid))
          .map((m) => (m === null ? 0 : Number(m[1]))),
      );
      const board: Board = {
        uid: `b-${String(n + 1)}`,
        title: spec.title,
        version: 1,
        updatedAt: this.stamp(),
        updatedBy: this.seed.session.user.name,
        etag: '1',
        spec: structuredClone(spec),
      };
      this.boards.push(board);
      this.folders.place(board.uid, folder);
      this.noteSave(board);
      return structuredClone(board);
    });
  }

  /** The routes of the importer (#888), over this stub's boards. */
  async raw(request: Request): Promise<Response> {
    this.imports ??= import('./stub/imports').then(
      (m) => new m.StubImports(this, this.seed.session.defaultTenant, this.now),
    );
    return (await this.imports).answer(request);
  }

  getBoardTree(tenant: string, signal?: AbortSignal): Promise<BoardTree> {
    return settle(() => {
      this.checkTenant(tenant);
      if (failOnce(STUB_FAIL_TREE_KEY)) throw new ApiError('network', 'stub: board tree failed');
      return this.folders.tree(this.boards);
    }, signal);
  }

  createFolder(tenant: string, title: string, parent: string, uid?: string): Promise<Folder> {
    return settle(() => {
      this.checkTenant(tenant);
      return this.folders.create(title, parent, uid);
    });
  }

  /** The server's questions before a move between the areas (#879, IA-029): the stub reads every rule. */
  private async askMove(): Promise<AskMove> {
    const any = this.rulesStore !== null || read(STUB_RULES_KEY) !== null;
    const rules = any ? await this.rules() : null;
    return (moved, share, said) => {
      const boards = moved.filter((uid) => this.boards.some((b) => b.uid === uid));
      if (share) {
        if (!this.folders.private || said === boards.length) return;
        throw new ApiError('conflict', 'stub: the move shows boards to everyone', {
          detail: { hint: { reason: 'share', boards: boards.length } },
        });
      }
      const linked = new Set(
        boards.flatMap((b) =>
          (rules?.linked(b) ?? []).filter((r) => r.links.length > 0).map((r) => r.uid),
        ),
      ).size;
      if (linked === 0 && !this.folders.private) return;
      throw new ApiError('conflict', 'stub: the move needs to be confirmed', {
        detail: {
          hint: {
            reason: 'confirm',
            boards: boards.length,
            links: { count: linked, hidden: false },
            filed: { count: 0, hidden: false },
          },
        },
      });
    };
  }

  async updateFolder(tenant: string, uid: string, change: FolderChange): Promise<Folder> {
    const ask = await this.askMove();
    return settle(() => {
      this.checkTenant(tenant);
      // Only a folder that goes to the other area is a move of its boards.
      return this.noteMoves(
        () => this.folders.update(uid, change, ask),
        (from, to) => from.area !== to.area,
      );
    });
  }

  deleteFolder(tenant: string, uid: string): Promise<FolderDeleted> {
    return settle(() => {
      this.checkTenant(tenant);
      const gone = this.noteMoves(() => this.folders.remove(uid));
      for (const g of this.graves.values()) if (g.folder === uid) g.folder = gone.parent;
      return gone;
    });
  }

  async moveBoard(
    tenant: string,
    uid: string,
    folder: string,
    confirm = false,
    shares?: number,
  ): Promise<void> {
    const ask = await this.askMove();
    return settle(() => {
      this.find(tenant, uid);
      const how = { confirm, ...(shares === undefined ? {} : { shares }) };
      this.noteMoves(() => {
        this.folders.move(uid, folder, how, ask);
      });
    });
  }

  saveBoard(
    tenant: string,
    uid: string,
    etag: string,
    spec: BoardSpec,
    message?: string,
    restoredFrom?: number,
  ): Promise<SaveResult> {
    return settle(() => {
      const b = this.find(tenant, uid);
      if (failOnce(STUB_FAIL_SAVE_KEY)) throw new ApiError('network', 'stub: save failed');
      if (failOnce(STUB_CONFLICT_SAVE_KEY)) {
        this.bump(b, b.spec);
        throw new BoardConflictError(structuredClone(b));
      }
      if (etag !== b.etag) throw new BoardConflictError(structuredClone(b));
      this.check(spec);
      if (canonicalJson(spec) === canonicalJson(b.spec)) {
        return { board: structuredClone(b), changed: false };
      }
      this.bump(b, structuredClone(spec), message, restoredFrom);
      return { board: structuredClone(b), changed: true };
    });
  }

  deleteBoard(tenant: string, uid: string, etag: string): Promise<void> {
    return settle(() => {
      const b = this.find(tenant, uid);
      if (etag !== b.etag) throw new BoardConflictError(structuredClone(b));
      this.boards.splice(this.boards.indexOf(b), 1);
      const from = this.folders.placeOf(uid);
      this.journal.push({ ...this.noted(b), kind: 'delete', from });
      const folder = this.folders.folderOf(uid);
      const way = this.folders.wayTo(folder)?.titles ?? [];
      this.graves.set(uid, { folder, way, at: this.stamp() });
      this.folders.place(uid, ROOT_FOLDER);
      this.deletedBoards.set(uid, b);
    });
  }

  /** As the server's; no board here is private by itself, and no uid is given away. */
  private deletedRows(): DeletedBoard[] {
    const { id, name } = this.seed.session.user;
    return [...this.graves]
      .map(([uid, { folder, way, at }]): DeletedBoard => {
        const { area, titles } = this.folders.wayTo(folder) ?? { area: 'shared', titles: [] };
        return {
          uid,
          title: this.deletedBoards.get(uid)?.title ?? '',
          folder,
          place: titles,
          area,
          private: false,
          ...(way.length > titles.length ? { folderGone: way } : {}),
          linkTaken: false,
          deletedAt: at,
          deletedBy: { kind: 'user', id, name },
        };
      })
      .reverse();
  }

  private bringBack(uid: string, how: BoardReturn): Promise<BoardReturned> {
    return settle(() => {
      const b = this.deletedBoards.get(uid);
      const row = this.deletedRows().find((r) => r.uid === uid);
      if (b === undefined || row === undefined)
        throw new ApiError('notFound', 'stub: no such board');
      const folder = how.folder ?? row.folder;
      this.folders.checkBoardFolder(folder);
      const to = this.folders.wayTo(folder);
      if (to?.area !== row.area)
        throw new ApiError('invalid', 'stub: a folder of the other area', {
          fields: [{ pointer: '/folder', messageKey: 'boards.folder.area' }],
        });
      this.graves.delete(uid);
      this.deletedBoards.delete(uid);
      b.etag = String(Number(b.etag) + 1);
      this.boards.push(b);
      this.folders.place(uid, folder);
      this.journal.push({ ...this.noted(b), kind: 'undelete', to: this.folders.placeOf(uid) });
      const { title, version, etag } = b;
      return {
        uid,
        title,
        version,
        etag,
        folder,
        place: to.titles,
        changed: true,
        linkTaken: false,
      };
    });
  }

  listStarred(tenant: string, signal?: AbortSignal): Promise<RefPage> {
    return settle(() => {
      this.checkTenant(tenant);
      const all = this.refs(this.starred()).sort((a, b) => {
        const x = a.title.toLowerCase();
        const y = b.title.toLowerCase();
        return x < y ? -1 : x > y ? 1 : a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0;
      });
      return {
        items: all.slice(0, MAX_LISTED_STARRED),
        truncated: all.length > MAX_LISTED_STARRED,
        applied: {},
      };
    }, signal);
  }

  setStarred(tenant: string, uid: string, starred: boolean): Promise<void> {
    return settle(() => {
      this.checkTenant(tenant);
      if (failOnce(STUB_FAIL_STAR_KEY)) throw new ApiError('network', 'stub: star failed');
      const current = this.starred();
      if (!starred) {
        write(STUB_STARRED_KEY, JSON.stringify(current.filter((x) => x !== uid)));
        return;
      }
      if (!this.boards.some((b) => b.uid === uid)) {
        throw new ApiError('notFound', `board ${uid} not found`);
      }
      if (!current.includes(uid)) write(STUB_STARRED_KEY, JSON.stringify([...current, uid]));
    });
  }

  listRecent(tenant: string, signal?: AbortSignal, limit?: number): Promise<RefPage> {
    return settle(() => {
      this.checkTenant(tenant);
      const n = limit ?? RECENT_LIMIT;
      const all = this.refs(this.recent().map((e) => e.uid));
      return { items: all.slice(0, n), truncated: all.length > n, applied: {} };
    }, signal);
  }

  recordView(tenant: string, uid: string, at: number, signal?: AbortSignal): Promise<void> {
    return settle(() => {
      this.find(tenant, uid);
      const entries = this.recent();
      const stored = entries.find((e) => e.uid === uid)?.at ?? -Infinity;
      // The later write first on an equal time: it goes before the entries it ties with.
      const entry = { uid, at: Math.max(stored, at) };
      const others = entries.filter((e) => e.uid !== uid);
      const i = others.findIndex((e) => e.at <= entry.at);
      const next =
        i === -1 ? [...others, entry] : [...others.slice(0, i), entry, ...others.slice(i)];
      write(STUB_RECENT_KEY, JSON.stringify(next.slice(0, RECENT_KEEP)));
    }, signal);
  }

  signOut(): Promise<'out' | 'others'> {
    return settle(() => {
      if (failOnce(STUB_FAIL_SIGN_OUT_KEY)) throw new ApiError('network', 'stub: sign-out failed');
      return 'out';
    });
  }

  /** Plans as the server does (plan #112 §3.9), then serves the synthetic series on the grid. */
  async queryRange(tenant: string, req: RangeRequest, signal?: AbortSignal): Promise<RangeResult> {
    if (anyStructured(req.vars)) await loadMirror();
    await queryHooks('range', req.query, req.priority === 'low', signal);
    const g = await settle(() => {
      this.checkTenant(tenant);
      // A ladder step from the range store is taken as the server takes it (#304 §A.1).
      const grid =
        req.stepMs === undefined
          ? promGrid(req.fromMs, req.toMs, req.widthPx)
          : promGridAt(req.fromMs, req.toMs, req.stepMs);
      if (grid === null) throw new ApiError('queryInvalid', 'the range is too long for the width');
      return grid;
    }, signal);
    req.onHeaders?.();
    const { planned, warn } = await this.plan(
      tenant,
      {
        query: req.query,
        vars: req.vars ?? {},
        kind: 'range',
        stepMs: g.stepMs,
        ...(req.scrapeMs === undefined ? {} : { scrapeMs: req.scrapeMs }),
        rate: req.rate ?? true,
        rangeMs: req.rangeMs ?? req.toMs - req.fromMs,
      },
      signal,
    );
    return settle(() => {
      const n = (g.endMs - g.startMs) / g.stepMs + 1;
      const timestamps = Float64Array.from({ length: n }, (_, i) => g.startMs + i * g.stepMs);
      const series = matching(
        /_bucket\b/.test(planned.query)
          ? stubBuckets(timestamps)
          : isWide(planned.query)
            ? stubWide(timestamps)
            : /\bstub_labels\b/.test(planned.query)
              ? stubLabels(timestamps)
              : stubSeries(timestamps, planned.query),
        req.filters,
      );
      const c = completeness(warn);
      const cut = cutSeries(series, req.top);
      return {
        planned: cut.top === undefined ? planned : { ...planned, top: cut.top },
        ...g,
        series: cut.series,
        completeness: req.query.includes('topk(1000')
          ? { ...c, truncated: true, warnings: [...c.warnings, TRUNCATED_WARNING] }
          : c,
        scope: STUB_SCOPE,
      };
    }, signal);
  }

  async queryInstant(
    tenant: string,
    req: InstantRequest,
    signal?: AbortSignal,
  ): Promise<InstantResult> {
    if (anyStructured(req.vars)) await loadMirror();
    await queryHooks('instant', req.query, false, signal);
    await settle(() => {
      this.checkTenant(tenant);
    }, signal);
    const { planned, warn } = await this.plan(
      tenant,
      {
        query: req.query,
        vars: req.vars ?? {},
        kind: 'instant',
        stepMs: req.stepMs ?? 0,
        ...(req.scrapeMs === undefined ? {} : { scrapeMs: req.scrapeMs }),
        ...(req.rangeMs === undefined ? {} : { rangeMs: req.rangeMs }),
        rate: true,
      },
      signal,
    );
    return settle((): InstantResult => {
      if (planned.valueType === 'scalar') {
        const value = valueScale() * synthLineValue(62, 0, req.atMs, 100, 40);
        return {
          planned,
          kind: 'scalar',
          scalar: { value, timestampMs: req.atMs },
          atMs: req.atMs,
          completeness: completeness(warn),
        };
      }
      return {
        planned,
        kind: 'series',
        resultType: 'vector',
        series: matching(stubSeries(Float64Array.of(req.atMs), planned.query), req.filters),
        atMs: req.atMs,
        completeness: completeness(warn),
      };
    }, signal);
  }

  /**
   * The server's route order (plan #112 §4.4, A.11), step for step: Prepare; Classify and the byte
   * guard on the substituted text (before any metadata read); the step; the metric types only when
   * the plan needs them (`promMetadata` stands in for the server's own read: 2 s, then degraded);
   * Plan; the guard on the planned text. Every refusal is the `ApiError` HttpApi maps from the
   * gateway's body.
   */
  private async plan(
    tenant: string,
    inputs: PlanInputs,
    signal?: AbortSignal,
  ): Promise<{ planned: PlannedQuery; warn: boolean }> {
    const { floorStep, isPlanError, prepare, reservedIn, typesFromMetadata } =
      planners ?? (await loadPlanners());
    const p = prepare(inputs);
    if (isPlanError(p)) throw toApiError(p);
    const { stubShape } = await import('./stub/promShape');
    const c = p.classify(stubShape(p.substituted));
    const first = c.reserved[0];
    if (c.source !== 'pulsus_db' && first !== undefined) throw reservedRefusal(first);
    const guarded = reservedIn(p.substituted);
    if (guarded !== null) throw reservedRefusal(guarded);
    const step = floorStep(inputs.stepMs, c.floorMs);
    const e = p.expandedAt(step);
    if (isPlanError(e)) throw toApiError(e);
    const shape = stubShape(e);
    let types: MetricTypes = {};
    let warn = false;
    if (p.needsTypes(shape)) {
      try {
        types = typesFromMetadata(
          (
            await within(
              this.promMetadata(tenant, { limit: METADATA_LIMIT }, signal),
              TYPES_WAIT_MS,
            )
          ).metrics,
        );
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') throw err;
        warn = true;
      }
    }
    const r = p.plan(step, shape, types);
    if (isPlanError(r)) throw toApiError(r);
    const sent = reservedIn(r.planned.query);
    if (sent !== null) throw reservedRefusal(sent, r.planned);
    return { planned: r.planned, warn };
  }

  /**
   * The server's LogQL route order (plan #116 §4.4, steps 3–6), step for step and synchronous:
   * Prepare; the Classify refusal and the byte guard on the substituted text; the processing cap
   * at the step (Resolve is the identity); Plan; and the authoritative Classify and byte guard on
   * the planned text. Every refusal is the `ApiError` HttpApi maps from the gateway's body.
   */
  private planLogs(inputs: LogsPlanInputs): LogqlPlannedQuery {
    const { isLogsPlanError, prepareLogs, RESERVED_MATCHER, reservedIn } = loadedPlanners();
    const p = prepareLogs(inputs);
    if (isLogsPlanError(p)) throw toApiError(p);
    if (p.class.source !== 'pulsus_db') throw reservedRefusal(RESERVED_MATCHER);
    const guarded = reservedIn(p.substituted);
    if (guarded !== null) throw reservedRefusal(guarded);
    const cap = p.checkCap(inputs.stepMs);
    if (cap !== null) throw toApiError(cap);
    const r = p.plan(inputs.stepMs);
    if (isLogsPlanError(r)) throw toApiError(r);
    if (r.class.source !== 'pulsus_db') throw reservedRefusal(RESERVED_MATCHER, r.planned);
    const sent = reservedIn(r.planned.query);
    if (sent !== null) throw reservedRefusal(sent, r.planned);
    return r.planned;
  }

  /** Deterministic: always `ok`, checked at 0. */
  checkDataSource(tenant: string, signal?: AbortSignal): Promise<DataSourceStatus> {
    return settle(() => {
      this.checkTenant(tenant);
      return { state: 'ok' as const, checkedAtMs: 0 };
    }, signal);
  }

  promLabels(tenant: string, _req: PromMatchRequest, signal?: AbortSignal): Promise<PromValues> {
    return settle(() => {
      this.checkTenant(tenant);
      return { values: [...STUB_PROM_LABELS], completeness: EMPTY_COMPLETENESS };
    }, signal);
  }

  promLabelValues(
    tenant: string,
    name: string,
    _req: PromMatchRequest,
    signal?: AbortSignal,
  ): Promise<PromValues> {
    return settle(() => {
      this.checkTenant(tenant);
      const values = name === '__name__' ? STUB_PROM_METRIC_NAMES : STUB_PROM_LABEL_VALUES;
      return { values: [...values], completeness: EMPTY_COMPLETENESS };
    }, signal);
  }

  promSeries(tenant: string, _req: PromMatchRequest, signal?: AbortSignal): Promise<PromSeriesSet> {
    return settle(() => {
      this.checkTenant(tenant);
      return { series: [], completeness: EMPTY_COMPLETENESS };
    }, signal);
  }

  /** The labels of `queryLogs`' stub streams (plan #66 Part A §3.2); no scope is planned. */
  logLabels(tenant: string, _req: LogMatchRequest, signal?: AbortSignal): Promise<PromValues> {
    return settle(() => {
      this.checkTenant(tenant);
      return { values: [...STUB_LOG_LABELS], completeness: EMPTY_COMPLETENESS };
    }, signal);
  }

  logLabelValues(
    tenant: string,
    name: string,
    _req: LogMatchRequest,
    signal?: AbortSignal,
  ): Promise<PromValues> {
    return settle(() => {
      this.checkTenant(tenant);
      return { values: [...(STUB_LOG_LABEL_VALUES[name] ?? [])], completeness: EMPTY_COMPLETENESS };
    }, signal);
  }

  /** The stub's label values for a variable query planned by the mirror (plan #289 §3.5). */
  variableValues(
    tenant: string,
    req: VariableValuesRequest,
    signal?: AbortSignal,
  ): Promise<VariableValues> {
    return Promise.all([loadPlanners(), loadMirror()]).then(
      ([{ isLogsPlanError, isPlanError, planVariableQuery, reservedIn }]) =>
        settle(() => {
          const plan = planVariableQuery(req.lang, req.query, req.vars ?? {});
          if (isPlanError(plan) || isLogsPlanError(plan)) throw toApiError(plan);
          if (plan.match !== null) {
            const reserved = reservedIn(plan.match);
            if (reserved !== null) throw reservedRefusal(reserved);
          }
          this.checkTenant(tenant);
          const all =
            req.lang === 'logql'
              ? (STUB_LOG_LABEL_VALUES[plan.label] ?? [])
              : plan.label === '__name__'
                ? STUB_PROM_METRIC_NAMES
                : STUB_PROM_LABEL_VALUES;
          const limit = req.limit ?? 1000;
          return { planned: plan, values: all.slice(0, limit), truncated: all.length > limit };
        }, signal),
    );
  }

  promMetadata(
    tenant: string,
    _req: { readonly metric?: string; readonly limit?: number },
    signal?: AbortSignal,
  ): Promise<PromMetadata> {
    return settle(() => {
      this.checkTenant(tenant);
      return { metrics: structuredClone(STUB_PROM_METADATA), completeness: EMPTY_COMPLETENESS };
    }, signal);
  }

  /** Unknown tenant → `notFound`; boards belong to the organisation, so it selects nothing else. */
  private checkTenant(tenant: string): void {
    if (!this.seed.session.tenants.some((t) => t.slug === tenant)) {
      throw new ApiError('notFound', `tenant ${tenant} not found`);
    }
  }

  private find(tenant: string, uid: string): Board {
    this.checkTenant(tenant);
    const b = this.boards.find((x) => x.uid === uid);
    if (b === undefined) throw new ApiError('notFound', `board ${uid} not found`);
    return b;
  }

  private check(spec: BoardSpec): void {
    const fields = checkBoardSpec(spec);
    if (fields.length > 0) throw new ApiError('invalid', 'invalid board', { fields });
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  /** A new version: version and etag + 1, `updatedAt` now. */
  private bump(b: Board, spec: BoardSpec, message?: string, restoredFrom?: number): void {
    b.version += 1;
    b.etag = String(Number(b.etag) + 1);
    b.updatedAt = this.stamp();
    b.title = spec.title;
    b.spec = spec;
    this.noteSave(b, message, restoredFrom);
  }

  /** What every entry of the journal says of the board. */
  private noted({ uid, version }: Board): Pick<StubEntry, 'uid' | 'version' | 'at' | 'isPrivate'> {
    const isPrivate = this.folders.private && this.folders.isPersonal(uid);
    return { uid, version, at: this.stamp(), isPrivate };
  }

  private noteSave(b: Board, message?: string, restoredFrom?: number): void {
    const note = {
      ...(message === undefined ? {} : { message }),
      ...(restoredFrom === undefined ? {} : { restoredFrom }),
    };
    this.journal.push({ ...this.noted(b), kind: 'save', spec: b.spec, ...note });
  }

  /** `change`, with a note of each board that `counts` as moved by it. */
  private noteMoves<T>(
    change: () => T,
    counts: (from: StubPlace, to: StubPlace) => boolean = () => true,
  ): T {
    const before = this.boards.map((b) => this.folders.placeOf(b.uid));
    const out = change();
    this.boards.forEach((b, i) => {
      const [from, to] = [before[i], this.folders.placeOf(b.uid)];
      if (from === undefined || JSON.stringify(from) === JSON.stringify(to) || !counts(from, to))
        return;
      this.journal.push({ ...this.noted(b), kind: 'move', from, to });
    });
    return out;
  }

  /** The stored starred uids: absent → the seed's default, invalid → none. */
  private starred(): string[] {
    const raw = read(STUB_STARRED_KEY);
    if (raw === null) return [...defaultStarred];
    const parsed = parseJson(raw);
    return Array.isArray(parsed) && parsed.every((x): x is string => typeof x === 'string')
      ? parsed
      : [];
  }

  /** The stored recent views, newest first; any invalid element → none. */
  private recent(): RecentEntry[] {
    const parsed = parseJson(read(STUB_RECENT_KEY));
    return Array.isArray(parsed) && parsed.every(isRecentEntry) ? parsed : [];
  }

  /** `{uid, title}` of each uid that is still a board, in the given order. */
  private refs(uids: readonly string[]): BoardRef[] {
    return uids.flatMap((uid) => {
      const b = this.boards.find((x) => x.uid === uid);
      return b === undefined ? [] : [{ uid, title: b.title, ...this.personal(uid) }];
    });
  }

  private personal(uid: string): { personal?: true } {
    return this.folders.isPersonal(uid) ? { personal: true } : {};
  }

  /**
   * A synthetic page of at most 30 entries, every one within `(fromMs, toMs]` (plan #65 Part B
   * §4.4): 1 s apart from `toMs` down (backward) or from `fromMs` up (forward), over three streams.
   */
  queryLogs(tenant: string, req: LogsRequest, signal?: AbortSignal): Promise<LogsResult> {
    // A structured value needs the rest of the planner mirror (plan #289).
    // The planner mirror, and for a structured value the rest of the variables mirror (#289).
    if (planners === null || (anyStructured(req.vars) && !mirrorLoaded())) {
      return Promise.all([loadPlanners(), anyStructured(req.vars) ? loadMirror() : null]).then(() =>
        this.queryLogs(tenant, req, signal),
      );
    }
    return settle(() => {
      this.checkTenant(tenant);
      const g = logGrid(req.fromMs, req.toMs, req.widthPx, req.minStepMs);
      if (g === null) throw new ApiError('queryInvalid', 'the range is too long for the width');
      const planned = this.planLogs({
        query: req.query,
        vars: req.vars ?? {},
        kind: 'range',
        stepMs: g.stepMs,
        ...(req.scrapeMs === undefined ? {} : { scrapeMs: req.scrapeMs }),
        rangeMs: req.toMs - req.fromMs,
      });
      const direction = req.direction ?? 'backward';
      const fromNs = BigInt(req.fromMs) * 1000000n;
      const toNs = BigInt(req.toMs) * 1000000n;
      const n = Math.min(req.limit ?? 1000, 30);
      const ts: bigint[] = [];
      for (let i = 0; ts.length < n; i++) {
        const t =
          direction === 'backward'
            ? toNs - BigInt(i) * 1000000000n
            : fromNs + BigInt(i + 1) * 1000000000n;
        if (t <= fromNs || t > toNs) break;
        ts.push(t);
      }
      const used = [0, 1, 2].filter((j) => ts.some((_, i) => i % 3 === j));
      const streams = used.map((j) => {
        const labels = {
          service_name: 'stub',
          pod: `stub-${String(j)}`,
          level: STUB_LEVELS[j] ?? 'info',
        };
        return { key: keyHash(labels), labels };
      });
      const frame: LogFrame = {
        direction,
        streams,
        tsNs: BigInt64Array.from(ts),
        streamIndex: Uint32Array.from(ts, (_, i) => used.indexOf(i % 3)),
        lines: ts.map((_, i) => `stub line ${String(i)}`),
        levels: Uint8Array.from(ts, (_, i) => LOG_LEVELS.indexOf(STUB_LEVELS[i % 3] ?? 'info')),
        metadata: ts.map(() => null),
        parsed: ts.map(() => null),
      };
      return {
        kind: 'streams' as const,
        fromMs: req.fromMs,
        toMs: req.toMs,
        stepMs: g.stepMs,
        frame,
        cursor: null,
        completeness: EMPTY_COMPLETENESS,
        planned,
      };
    }, signal);
  }

  /** Three level frames (`error`, `warn`, `info`) of synthetic counts on the grid. */
  queryVolume(tenant: string, req: VolumeRequest, signal?: AbortSignal): Promise<VolumeResult> {
    // A structured value needs the rest of the planner mirror (plan #289).
    // The planner mirror, and for a structured value the rest of the variables mirror (#289).
    if (planners === null || (anyStructured(req.vars) && !mirrorLoaded())) {
      return Promise.all([loadPlanners(), anyStructured(req.vars) ? loadMirror() : null]).then(() =>
        this.queryVolume(tenant, req, signal),
      );
    }
    return settle(() => {
      this.checkTenant(tenant);
      const g = logGrid(req.fromMs, req.toMs, req.widthPx);
      if (g === null) throw new ApiError('queryInvalid', 'the range is too long for the width');
      const planned = this.planLogs({
        query: req.query,
        vars: req.vars ?? {},
        kind: 'volume',
        stepMs: g.stepMs,
        rangeMs: req.toMs - req.fromMs,
      });
      const n = (g.endMs - g.startMs) / g.stepMs + 1;
      const timestamps = Float64Array.from({ length: n }, (_, i) => g.startMs + i * g.stepMs);
      const series = ['error', 'warn', 'info'].map((level, j) => {
        const labels = { level };
        return {
          key: keyHash(labels),
          labels,
          timestamps,
          values: timestamps.map((t) => Math.round(Math.abs(synthLineValue(65, j, t, 20, 10)))),
        };
      });
      return { ...g, series, completeness: EMPTY_COMPLETENESS, planned };
    }, signal);
  }

  /**
   * The log patterns of a window (T26-041; #376 §4.6): the planner mirror plans the text as the
   * range route does, then `stub/patterns` (its own chunk) answers R, the statuses or `pipeline`.
   */
  queryPatterns(
    tenant: string,
    req: PatternsRequest,
    signal?: AbortSignal,
  ): Promise<PatternsResult> {
    if (planners === null || (anyStructured(req.vars) && !mirrorLoaded())) {
      return Promise.all([loadPlanners(), anyStructured(req.vars) ? loadMirror() : null]).then(() =>
        this.queryPatterns(tenant, req, signal),
      );
    }
    return import('./stub/patterns').then(({ patternStepMs, stubPatterns }) =>
      settle(() => {
        this.checkTenant(tenant);
        const stepMs = patternStepMs(req.fromMs, req.toMs);
        const planned = this.planLogs({
          query: req.query,
          vars: req.vars ?? {},
          kind: 'range',
          stepMs,
          rangeMs: req.toMs - req.fromMs,
        });
        return stubPatterns(req, planned, stepMs);
      }, signal),
    );
  }

  /**
   * The rule store, made on first use from its own chunk (#528): the rule spec validator and the
   * planner mirrors it reads stay out of the initial bundle, which always holds this stub.
   */
  private rules(): Promise<StubRules> {
    this.rulesStore ??= import('./stub/rules').then((m) => {
      const r = new m.StubRules(
        this.now,
        () => this.seed.session.user.name,
        () => this.seed.session.tenants.map((t) => t.slug),
        (uid): BoardHead => {
          // To alerting a personal board is a missing one (#879).
          if (this.folders.isPersonal(uid)) return { status: 'missing' };
          const b = this.boards.find((x) => x.uid === uid);
          if (b !== undefined) return { status: 'live', version: b.version, spec: b.spec };
          const v = this.deletedBoards.get(uid);
          return v === undefined
            ? { status: 'missing' }
            : { status: 'deleted', version: v.version };
        },
        (uid) => this.folders.titleOf(uid),
      );
      // The rules hook (#529), compiled out of HTTP builds like the boards hook.
      if (import.meta.env.VITE_API_MODE !== 'http') {
        const raw = parseJson(read(STUB_RULES_KEY));
        const states = parseJson(read(STUB_RULE_STATES_KEY));
        if (Array.isArray(raw)) {
          r.seed(raw as unknown[], Array.isArray(states) ? (states as unknown[]) : []);
        }
      }
      return r;
    });
    return this.rulesStore;
  }

  /**
   * Sets a stub rule's evaluated state (#576 §4.6): what the evaluator would have left, for tests
   * and the demo. The rule store loads on first use; this waits for it.
   */
  setStubRuleState(uid: string, s: StubRuleState): void {
    void this.rules().then((r) => {
      r.setState(uid, s);
    });
  }

  async listAlertRules(req: RuleListRequest, signal?: AbortSignal): Promise<RulePage> {
    const r = await this.rules();
    return settle(() => r.list(req), signal);
  }

  async exportAlertRules(
    req: Omit<RuleListRequest, 'limit' | 'cursor'>,
    signal?: AbortSignal,
  ): Promise<string> {
    const r = await this.rules();
    return settle(() => r.export(req), signal);
  }

  async importAlertRules(
    yaml: string,
    opts: { readonly dryRun: true } | { readonly dryRun: false; readonly digest: string },
    signal?: AbortSignal,
  ): Promise<RuleImportReport> {
    const r = await this.rules();
    return settle(() => r.importReport(yaml, opts.dryRun), signal);
  }

  async ruleFilterOptions(
    field: RuleOptionField,
    q: string,
    cursor: string | null,
    signal?: AbortSignal,
  ): Promise<RuleFilterOptionPage> {
    const r = await this.rules();
    return settle(() => r.options(field, q, cursor), signal);
  }

  async getAlertRule(uid: string, signal?: AbortSignal): Promise<AlertRule> {
    const r = await this.rules();
    return settle(() => r.get(uid), signal);
  }

  async createAlertRule(
    spec: AlertRuleSpec,
    idempotencyKey?: string,
    opts?: { readonly paused?: true },
  ): Promise<CreatedAlertRule> {
    const r = await this.rules();
    return settle(() => r.create(spec, idempotencyKey, opts?.paused === true));
  }

  async pauseAlertRule(
    uid: string,
    etag: string,
  ): Promise<{ readonly rule: AlertRule; readonly changed: boolean }> {
    const r = await this.rules();
    return settle(() => r.setPaused(uid, etag, true));
  }

  async resumeAlertRule(
    uid: string,
    etag: string,
  ): Promise<{ readonly rule: AlertRule; readonly changed: boolean }> {
    const r = await this.rules();
    return settle(() => r.setPaused(uid, etag, false));
  }

  /**
   * The pin route (#579) as `StubRules.pin` answers it; a new chart is saved on the board as its
   * next version (version + 1, no ETag asked, as the server does).
   */
  async pinAlertRuleLink(
    uid: string,
    etag: string,
    pin: AlertRulePin,
  ): Promise<{ readonly rule: AlertRule; readonly changed: boolean }> {
    const r = await this.rules();
    return settle(() =>
      r.pin(uid, etag, pin, (board, spec) => {
        const b = this.boards.find((x) => x.uid === board);
        if (b === undefined) throw new ApiError('notFound', 'board not found');
        this.bump(b, spec);
        return b.version;
      }),
    );
  }

  async createAlertRules(
    specs: readonly AlertRuleSpec[],
    idempotencyKey: string,
  ): Promise<readonly CreatedAlertRule[]> {
    const r = await this.rules();
    return settle(() => r.createBatch(specs, idempotencyKey));
  }

  async saveAlertRule(
    uid: string,
    etag: string,
    spec: AlertRuleSpec,
  ): Promise<{ readonly rule: AlertRule; readonly changed: boolean }> {
    const r = await this.rules();
    return settle(() => r.save(uid, etag, spec));
  }

  async deleteAlertRule(uid: string, etag: string): Promise<void> {
    const r = await this.rules();
    return settle(() => {
      r.remove(uid, etag);
    });
  }

  async detachAlertRuleLink(
    uid: string,
    etag: string | null,
    board: string,
    panel: string,
  ): Promise<DetachOutcome> {
    const r = await this.rules();
    return settle(() => r.detach(uid, etag, board, panel));
  }

  async getAlertRuleLinkDrift(
    uid: string,
    board: string,
    panel: string,
    signal?: AbortSignal,
  ): Promise<LinkDrift> {
    const r = await this.rules();
    return settle(() => r.drift(uid, board, panel), signal);
  }

  async resyncAlertRuleLink(
    uid: string,
    etag: string,
    board: string,
    panel: string,
    expect: ResyncExpect,
  ): Promise<{ readonly rule: AlertRule; readonly changed: boolean }> {
    const r = await this.rules();
    return settle(() => r.resync(uid, etag, board, panel, expect));
  }

  logFields(): Promise<LogFieldsApi> {
    return import('./stub/logFields').then((m) => m.stubLogFields);
  }

  promBrowse(): Promise<PromBrowseApi> {
    return import('./stub/promBrowse').then((m) => m.stubPromBrowse);
  }

  /** The stub's silences, over its alerts and rules. */
  silences(): Promise<StubSilences> {
    this.silencesStore ??= Promise.all([
      import('./stub/silences'),
      this.events(),
      this.rules(),
    ]).then(([m, events, rules]) => {
      const s = new m.StubSilences(this.now, events, rules);
      if (import.meta.env.VITE_API_MODE !== 'http') {
        const raw = parseJson(read(STUB_SILENCES_KEY));
        if (Array.isArray(raw)) s.seed(raw as StubSilenceSeed[]);
      }
      return s;
    });
    return this.silencesStore;
  }

  /** The stub's saved queries; none at first. Private as its boards are. */
  savedQueries(): Promise<StubSavedQueries> {
    this.savedQueriesStore ??= import('./stub/savedQueries').then((m) => {
      const { id, name } = this.seed.session.user;
      const isPrivate = this.folders.private;
      const author = { kind: isPrivate ? 'user' : 'local', name } as const;
      return new m.StubSavedQueries(this.now, { id, author }, isPrivate);
    });
    return this.savedQueriesStore;
  }

  /** Of every board, also of deleted ones. */
  boardHistory(): Promise<StubBoardHistory> {
    this.historyStore ??= import('./stub/boardHistory').then((m) => {
      const { id, name } = this.seed.session.user;
      return new m.StubBoardHistory({
        seed: this.seed.boards,
        journal: this.journal,
        person: { kind: 'user', id, name },
        head: (uid) => {
          const live = this.boards.find((b) => b.uid === uid);
          const b = live ?? this.deletedBoards.get(uid);
          if (b === undefined) return null;
          const { title, version, etag } = b;
          return { title, version, etag, deleted: live === undefined };
        },
        isPrivate: (uid) => this.folders.private && this.folders.isPersonal(uid),
        importName: async (uid, version) => (await this.imports)?.nameOf(uid, version),
        deleted: () => this.deletedRows(),
        bringBack: (uid, how) => this.bringBack(uid, how),
        restore: (uid, etag, spec, from, message) =>
          this.saveBoard(this.seed.session.tenants[0]?.slug ?? '', uid, etag, spec, message, from),
      });
    });
    return this.historyStore;
  }

  traces(): Promise<TracesApi> {
    return import('./stub/traces').then((m) => m.stubTraces);
  }

  /** The stub's users (#60). */
  users(): Promise<StubUsers> {
    this.usersStore ??= import('./stub/users').then(
      (m) => new m.StubUsers(this.now, this.seed.session.user.id),
    );
    return this.usersStore;
  }

  /** The stub's audit log, made up; tests replace its entries (`reset`). */
  audit(): Promise<StubAudit> {
    this.auditStore ??= import('./stub/audit').then(
      (m) => new m.StubAudit(this.now, this.seed.session.user),
    );
    return this.auditStore;
  }

  /** Of the same people. */
  async tokens(): Promise<StubTokens> {
    return (await this.users()).tokens;
  }

  /** The stub's contact points; tests replace them (`reset`). */
  contacts(): Promise<StubContacts> {
    this.contactsStore ??= import('./stub/contacts').then((m) => {
      const c = new m.StubContacts(this.now);
      if (import.meta.env.VITE_API_MODE !== 'http') {
        const raw = parseJson(read(STUB_CONTACT_POINTS_KEY)) as {
          points: readonly ContactPoint[];
          used?: Readonly<Record<string, Partial<ContactPointUsedBy>>>;
        } | null;
        if (Array.isArray(raw?.points)) c.reset(raw.points, raw.used);
      }
      return c;
    });
    return this.contactsStore;
  }

  /** The stub's notification policy; tests replace it (`reset`) and what it answers. */
  routing(): Promise<StubRouting> {
    this.routingStore ??= Promise.all([import('./stub/routing'), this.contacts()]).then(
      ([m, contacts]) => {
        const r = new m.StubRouting(this.now, () => contacts.list().items);
        if (import.meta.env.VITE_API_MODE !== 'http') {
          const raw = parseJson(read(STUB_POLICY_KEY));
          if (raw !== null && typeof raw === 'object') r.reset(raw);
        }
        return r;
      },
    );
    return this.routingStore;
  }

  async getPolicy(signal?: AbortSignal): Promise<NotificationPolicy> {
    const r = await this.routing();
    return settle(() => r.get(), signal);
  }

  async savePolicy(etag: string, tree: PolicyTree): Promise<PolicySaveResult> {
    const r = await this.routing();
    return settle(() => r.save(etag, tree));
  }

  async importPolicy(yaml: string, signal?: AbortSignal): Promise<PolicyImport> {
    const r = await this.routing();
    return settle(() => r.import(yaml), signal);
  }

  async exportPolicy(): Promise<string> {
    const r = await this.routing();
    return settle(() => r.export());
  }

  async routingDestinations(
    req: RoutingDestinationsRequest,
    signal?: AbortSignal,
  ): Promise<RoutingDestinations> {
    const r = await this.routing();
    return settle(() => r.destinations(req), signal);
  }

  async simulateRouting(
    req: RoutingSimulateRequest,
    signal?: AbortSignal,
  ): Promise<RoutingSimulation> {
    const r = await this.routing();
    return settle(() => r.simulate(req), signal);
  }

  /** The stub's alert events; tests replace them (`reset`) and what the first page says. */
  events(): Promise<StubEvents> {
    this.eventsStore ??= import('./stub/events').then((m) => new m.StubEvents(this.now));
    return this.eventsStore;
  }

  async listAlertEvents(
    q: AlertEventQuery,
    prior?: AlertEventPage,
    signal?: AbortSignal,
  ): Promise<AlertEventPage> {
    const e = await this.events();
    if (import.meta.env.VITE_API_MODE !== 'http') {
      e.arrive(Number(read(STUB_NEW_ALERTS_KEY) ?? 0));
    }
    return settle(() => e.list(q, prior), signal);
  }

  async getAlertEvent(
    ref: AlertEventRef,
    _prior?: AlertEventDetail,
    signal?: AbortSignal,
  ): Promise<AlertEventDetail> {
    const e = await this.events();
    return settle(() => e.detail(ref), signal);
  }

  async listAlertEventMessages(
    ref: AlertEventRef,
    page: { readonly limit: number; readonly cursor?: string },
    signal?: AbortSignal,
  ): Promise<AlertEventMessages> {
    const e = await this.events();
    return settle(() => e.messages(ref, page), signal);
  }

  async getAlertEventSeries(
    ref: AlertEventRef,
    w: { readonly from: number; readonly to: number },
    signal?: AbortSignal,
  ): Promise<RulePreview> {
    const [e, r] = await Promise.all([this.events(), this.rules()]);
    return settle(() => {
      const p = r.preview({ draft: e.draft(ref), ...w }, stubSeries, completeness(false));
      return e.series === null ? p : { ...p, ...e.series(p) };
    }, signal);
  }

  async setAlertAck(
    ref: Pick<AlertEventRef, 'rule' | 'instance'>,
    since: number,
    acked: boolean,
  ): Promise<void> {
    const e = await this.events();
    return settle(() => {
      e.setAck(ref, since, acked);
    });
  }

  async listContactPoints(signal?: AbortSignal): Promise<ContactPointPage> {
    const c = await this.contacts();
    return settle(() => c.list(), signal);
  }

  async getContactPoint(uid: string, signal?: AbortSignal): Promise<ContactPoint> {
    const c = await this.contacts();
    return settle(() => c.get(uid), signal);
  }

  async createContactPoint(body: ContactPointBody): Promise<ContactPoint> {
    const c = await this.contacts();
    return settle(() => c.create(body));
  }

  async saveContactPoint(
    uid: string,
    etag: string,
    body: ContactPointBody,
  ): Promise<ContactPointSaveResult> {
    const c = await this.contacts();
    return settle(() => c.save(uid, etag, body));
  }

  async deleteContactPoint(uid: string, etag: string, confirm?: string): Promise<void> {
    const c = await this.contacts();
    return settle(() => {
      c.remove(uid, etag, confirm);
    });
  }

  async contactPointUsedBy(uid: string, signal?: AbortSignal): Promise<ContactPointUsedBy> {
    const c = await this.contacts();
    return settle(() => c.usedBy(uid), signal);
  }

  async moveRole(
    uid: string,
    role: ContactPointRole,
    from: string,
  ): Promise<ContactPointSaveResult> {
    const c = await this.contacts();
    return settle(() => c.moveRole(uid, role, from));
  }

  async testIntegration(
    uid: string,
    integration: string,
    signal?: AbortSignal,
  ): Promise<ContactPointTestResult> {
    const c = await this.contacts();
    return settle(() => c.test(uid, integration), signal);
  }

  async alertingStatus(signal?: AbortSignal): Promise<AlertingStatus> {
    const c = await this.contacts();
    return settle(() => c.status(), signal);
  }

  /**
   * The preview route as the stub answers it (#528 §3.6): the draft checked as the server checks
   * it (`checkRuleSpec` with the placeholders), the condition ref's text (an expression expanded as
   * the server writes it) on the exact grid of its `planStepMs` or the interval, and made-up series.
   */
  async previewAlertRule(
    body: { readonly draft: PreviewDraft; readonly from: number; readonly to: number },
    signal?: AbortSignal,
  ): Promise<RulePreview> {
    const r = await this.rules();
    return settle(() => r.preview(body, stubSeries, completeness(false)), signal);
  }

  getBoardAlertOverlays(
    uid: string,
    w: { readonly fromMs: number; readonly toMs: number },
    _prior?: BoardAlertOverlays,
    signal?: AbortSignal,
  ): Promise<BoardAlertOverlays> {
    if (this.folders.isPersonal(uid))
      return Promise.reject(new ApiError('notFound', 'board not found'));
    return this.stubOverlays({ board: uid }, w, (store) => store.linked(uid), signal);
  }

  /** The stub Explore overlay read (#647 §3.1): the stub rules matched by hash; no history. */
  getExploreAlertOverlays(
    tenant: string,
    hashes: readonly string[],
    w: { readonly fromMs: number; readonly toMs: number },
    _prior?: ExploreAlertOverlays,
    signal?: AbortSignal,
  ): Promise<ExploreAlertOverlays> {
    return this.stubOverlays({ tenant }, w, (store) => store.explore(hashes, tenant), signal);
  }

  /**
   * An overlay read's answer: `head`, the window and `rules`' overlays (no history, no ETag). No
   * rule exists before the rule store is first used: a page loads no rule chunk for none.
   */
  private async stubOverlays<H extends object>(
    head: H,
    w: { readonly fromMs: number; readonly toMs: number },
    rules: (store: StubRules) => StubLinkedRule[],
    signal?: AbortSignal,
  ): Promise<H & { from: number; to: number; rules: AlertRuleOverlay[]; etag: null }> {
    const store = this.rulesStore === null ? null : await this.rulesStore;
    const { stubOverlays } =
      store === null ? { stubOverlays: null } : await import('./stub/overlays');
    return settle(
      () => ({
        ...head,
        from: w.fromMs,
        to: w.toMs,
        rules: store === null || stubOverlays === null ? [] : stubOverlays(rules(store)),
        etag: null,
      }),
      signal,
    );
  }

  /** The stub backtest (#578): three synthetic series on the epoch grid (the stub knows no offsets). */
  backtestChunk(body: BacktestChunkRequest, signal?: AbortSignal): Promise<BacktestChunk> {
    const k = valueScale();
    return settle(
      () =>
        stubBacktestChunk(
          body,
          0,
          [0, 1, 2].map((j) => ({ __name__: 'stub_metric', series: String(j) })),
          (j, t) => k * synthLineValue(62, j, t, 100, 40),
        ),
      signal,
    );
  }

  /** The stub context: one group, no incident source. */
  backtestContext(body: BacktestContextRequest, signal?: AbortSignal): Promise<BacktestContext> {
    return settle(() => stubBacktestContext(body), signal);
  }

  /**
   * A preview of one webhook integration whose raw body is the request itself (#709): the stub has
   * no delivery engine, so it shows what it was asked.
   */
  previewNotification(
    req: AlertNotificationPreviewRequest,
    signal?: AbortSignal,
  ): Promise<AlertNotificationPreview> {
    return settle(() => {
      const raw = JSON.stringify(req, null, 2);
      const draft = req.rule.draft !== undefined;
      return {
        renderedAt: Date.now(),
        identity: draft ? 'draft' : 'saved',
        notify: req.rule.notify ?? true,
        source: 'job' in req.firing ? 'job' : 'backtest',
        status: 'firing',
        alerts: 1,
        policyVersion: null,
        groupIdPlaceholder: true,
        truncated: false,
        targets: [
          {
            routeId: null,
            routePath: [],
            contactPoint: { uid: 'stub', name: 'Stub webhook' },
            integrations: [
              {
                uid: 'stub-1',
                kind: 'webhook',
                status: 'rendered',
                reason: null,
                sent: false,
                withheld: 0,
                members: null,
                fallback: null,
                stored: null,
                errors: [],
                kept: 1,
                truncated: 0,
                size: raw.length,
                sha256: null,
                payload: { kind: 'webhook', raw },
              },
            ],
          },
        ],
      };
    }, signal);
  }

  listAlertNotifications(
    uid: string,
    _q: { readonly from: number; readonly to: number; readonly limit?: number },
    signal?: AbortSignal,
  ): Promise<AlertNotificationPage> {
    return settle(
      () => ({ rule: { uid, title: uid, paused: false, deleted: false }, items: [] }),
      signal,
    );
  }
}

/**
 * The page-wide range store (#304 §3.2, §4; ADR-0038): board PromQL range data held as buckets of
 * 256 grid points per identity (tenant, scope epoch, text, variables, rate chip, macro window,
 * step), shared across panels, pans, zooms and refreshes. A view's visible buckets are fetched
 * `interactive` and, for a line, one window either side `prefetch` (PRF-028); a pan of up to one
 * window paints from held data. Writes are ordered per bucket (§4.2), freshness is per bucket
 * (§4.3), scope changes drop the tenant and every cached read is bounded by a lease (§4.5), and
 * memory has hard bounds with a bypass to today's single request (§4.2, §4.7).
 *
 * Part B: the family of an identity (every step) fills a view's missing buckets as a rank 0
 * paint, a cold line view is fetched coarse first (width / 4) with the fine pass 120 ms later,
 * and a line view's zoom-out ladder (3×, 9×) is prefetched in the background.
 *
 * Every request of a step has one length (#811, ADR-0087): PulsusDB picks the rollup level from it,
 * so parts fetched apart are of one level. A request covers `RUN_BUCKETS` buckets and a few points
 * past them that are dropped; `write` keeps only the buckets that weren't fresh.
 *
 * The context gate (#562, ADR-0075; a 'gated' store): the flanks and the ladder (the context) are
 * queued but not started while a panel or Explore query is fetching, and start once none has for
 * `CONTEXT_QUIET_MS`; the ladder is fetched only once armed (a gesture, or `LADDER_IDLE_MS` of an
 * open gate).
 */
import type { Api } from '../api/Api';
import { isApiError, type TopRequest } from '../api/types';
import { atStep, coarseStep, ladderOf, type LadderLevel } from '../boards/rangeView';
import type { TimeWindow } from '../engine/api';
import {
  bucketLastMs,
  bucketOf,
  bucketStartMs,
  bucketsOf,
  padOf,
  settleMs,
  windowsOf,
  BUCKET_STEPS,
  RUN_BUCKETS,
  type Run,
  type Window,
} from './buckets';
import type { RangeResult, ScopeStamp } from './decode';
import { fillRange, type StepSource } from './rangeFill';
import { createScheduler, type RangeClass, type Scheduler } from './rangeScheduler';
import { StalledRequest, withTimeout } from './requestTimeout';
import { whenFree } from './whenFree';
import { mergeCompleteness, slice, spanBytes, stitch, type Part } from './rangeStitch';
import type { Grid } from './step';

export type { RangeClass, Part };
export { stitch };

export interface RangeIdentity {
  readonly tenant: string;
  /** The tenant's scope epoch when the view was planned (§4.5). */
  readonly scope: string;
  readonly text: string;
  readonly vars: string;
  /** JSON of the label filters' `[key, value]` pairs (#193); absent or `[]` = none. */
  readonly filters?: string;
  readonly rate: boolean;
  /** The window the range macros see; null unless the text uses one. */
  readonly rangeMs: number | null;
  readonly stepMs: number;
  /** The query's data interval (ADR-0092): its rate windows are other values. Absent = 15 s. */
  readonly scrapeMs?: number;
}

export interface RangeView {
  readonly id: RangeIdentity;
  /** JSON of `id`'s fields in order. */
  readonly idKey: string;
  /** `chartGrid` of the window: today's visible grid. */
  readonly grid: Grid;
  readonly visible: Run;
  /** [] unless line (§4.1). */
  readonly flanks: readonly Run[];
  readonly windowMs: number;
  readonly epoch: number;
  readonly anchorMs: number;
  /** Sent as `width_px` (the server still validates it). */
  readonly widthPx: number;
  readonly line: boolean;
  /** Drawn as bars over time: the zoom-out ladder has their steps, and there is no coarse pass (#849). */
  readonly bars?: boolean;
  /** The panel's least step (ADR-0092), the ladder's and the coarse pass's too; absent: none. */
  readonly minMs?: number;
  /**
   * A comparison layer of the 3D view (#819), and whether its chart is on screen. Refused, it fails alone:
   * the identity it shares with the chart is not bypassed.
   */
  readonly layer?: () => boolean;
  /** No part of the range is held with more series than these (T07-043): the server says so, and sends no more. Absent: any. */
  readonly most?: TopRequest;
  /** Its answer shows and came in one request (T07-043), so nothing of it is held: it is read as the flanks are, before them. */
  readonly answered?: boolean;
}

export interface Assembled {
  readonly held: RangeResult;
  readonly visible: RangeResult;
  /** The visible grid: the line's auto-fit window (§A.3). */
  readonly fit: TimeWindow;
  /** Held spans not fresh for the view (§4.3). */
  readonly stale: readonly TimeWindow[];
  /** 1: every visible bucket at the view's step; 0: a fill from other steps (Part B). */
  readonly rank: 0 | 1;
  /** The visible part's identity (its segments and stale spans): equal when only flanks changed. */
  readonly vsig: string;
  /** A fill (`peekFilled`): requests of the view are still out, so what it lacks may yet come (#888). */
  readonly partial?: true;
}

/** Admission refused (§4.2): the panel uses today's single request. */
export class StoreBypass extends Error {
  constructor(message = 'range store: admission refused') {
    super(message);
    this.name = 'StoreBypass';
  }
}

export type ScopeObservation = ScopeStamp;

export interface RangeStore {
  /** Resolves when every visible bucket is held and fresh; `StoreBypass` when not admitted. */
  load(owner: string, v: RangeView, signal?: AbortSignal): Promise<Assembled>;
  retain(owner: string, v: RangeView): void;
  release(owner: string): void;
  /** The assembly whenever every visible bucket is held (fresh or stale) and the lease is valid. */
  peek(v: RangeView): Assembled | null;
  /** `peek`, else the visible buckets with missing ones filled from the family (rank 0). */
  peekFilled(v: RangeView): Assembled | null;
  /** JSON of `stale` (for `useSyncExternalStore`). */
  staleSpans(v: RangeView): string;
  /** Every visible bucket is held and fresh for `v` (a load would issue no request). */
  fresh(v: RangeView): boolean;
  /**
   * `v` takes today's single request: its identity is not admitted (§4.2), or its fixed-length
   * request was refused and is longer than `v` needs (#811).
   */
  bypassed(v: Pick<RangeView, 'idKey' | 'grid' | 'most'>): boolean;
  scopeOf(tenant: string): string;
  /** A cached read is allowed: the current epoch was confirmed less than 5 min ago. */
  leaseValid(tenant: string): boolean;
  /** Order and lease (§4.5): `atMs` is the receipt time of the response or bootstrap. */
  observeScope(tenant: string, sc: ScopeObservation, atMs: number): void;
  dropTenant(tenant: string): void;
  /**
   * Notifies the tenant's subscribers of a lease that has expired since the last tick, and an
   * identity's of a refusal that has (`REFUSED_MS`).
   */
  tick(): void;
  /** `key`: an `idKey`, or a tenant. */
  subscribe(key: string, cb: () => void): () => void;
  /** Called with the tenant whenever its data is dropped (a scope change, `scope_denied`, a switch). */
  onDrop(cb: (tenant: string) => void): () => void;
  /** The store's clock (the lease's time base). */
  now(): number;
  stats(): {
    readonly bytes: number;
    readonly pinnedBytes: number;
    readonly assemblyBytes: number;
    readonly inFlight: number;
    /** Released owners whose loads have not settled yet (#562). */
    readonly released: number;
  };
  readonly scheduler: Scheduler;
  /** False: every range run takes today's single request (still through the scheduler). */
  readonly enabled: boolean;
  /** Called by `watchForeground`: a panel or Explore query is fetching (true) or none is. */
  setForeground(busy: boolean): void;
  /** The ladder is fetched from now on for every retained line view. Idempotent. */
  armLadder(): void;
  /** `open`: context jobs may start; `ladder`: armed. Eager: always both true. */
  context(): { readonly open: boolean; readonly ladder: boolean };
  /** Called on every change of `context()`. */
  onContext(cb: () => void): () => void;
}

/** Every stored segment, pinned included. */
export const STORE_BYTES = 128 << 20;
/** The stitched arrays of all retained views. */
export const ASSEMBLY_BYTES = 64 << 20;
/** Series × points of one view's held span. */
export const HELD_CELLS = 1 << 21;
/** A cached read is served only this long after the epoch was last confirmed (§4.5). */
export const LEASE_MS = 300_000;
/** A ladder level that takes more requests isn't prefetched: a zoom-out loads it (#811). */
export const LADDER_MAX_REQUESTS = 3;
/** The data crossfade (ADR-0039, T02-007). */
export const FADE_MS = 150;
/** The fine pass follows the coarse one after the view is unchanged this long (T07-011). */
export const COARSE_DEBOUNCE_MS = 120;
/**
 * A flank or ladder bucket fetched under the view's refresh epoch at an earlier anchor (a relative
 * refresh: each auto-refresh tick moves the anchor) is good enough for the background passes this
 * long; past it they fetch it again. A visible bucket is always fresh by `fresh` alone, so a pan
 * or zoom onto a flank or a ladder level refetches its volatile head first.
 */
export const PREFETCH_MAX_AGE_MS = 120_000;
/** The context gate opens after no panel or Explore query has fetched for this long (#562). */
export const CONTEXT_QUIET_MS = 1_000;
/** The ladder arms itself after the gate has stayed open this long (#562). */
export const LADDER_IDLE_MS = 5_000;
/**
 * After PulsusDB refused a request of the fixed length for its cost, windows shorter than such a
 * request take the panel's single request for this long (#811): each new try costs a heavy query.
 */
export const REFUSED_MS = 300_000;
/** A visible run is fetched at most this many times per load (responses discarded by scope). */
const LOAD_ATTEMPTS = 4;

export interface StoreDeps {
  readonly api: Pick<Api, 'queryRange'>;
  readonly scheduler?: Scheduler;
  /** Wall-clock ms (the lease); default `Date.now`. */
  readonly now?: () => number;
  /** 0 ≤ r < 1, for the spread of the busy waits; default `Math.random`. */
  readonly random?: () => number;
  /** False: the store holds nothing and every run is ineligible (a kill switch); default true. */
  readonly enabled?: boolean;
  /** The coarse pass's debounce timer; default `setTimeout`. */
  readonly timers?: {
    set(f: () => void, ms: number): unknown;
    clear(h: unknown): void;
  };
  /**
   * 'eager' (default; tests and an unwired store): context runs at once and the ladder is always
   * armed (today's behaviour). 'gated' (the page's store): the context gate (#562).
   */
  readonly context?: 'eager' | 'gated';
  /** The request lengths (tests only); default: the table and `LADDER_MAX_REQUESTS`. */
  readonly lengths?: {
    readonly buckets: (stepMs: number) => number;
    readonly pad: (stepMs: number) => number;
    readonly ladder: number;
  };
}

/** The filters member of a key: none without filters, so an unfiltered key is unchanged (#193). */
const filtersPart = (id: RangeIdentity): string[] =>
  id.filters === undefined || id.filters === '[]' ? [] : [id.filters];

/** The data interval's member, tagged: none at 15 s, so every key of before is unchanged (ADR-0092). */
const scrapePart = (id: RangeIdentity): { scrapeMs: number }[] =>
  id.scrapeMs === undefined ? [] : [{ scrapeMs: id.scrapeMs }];

export function identityKey(id: RangeIdentity): string {
  return JSON.stringify([
    id.tenant,
    id.scope,
    id.text,
    id.vars,
    id.rate,
    id.rangeMs,
    id.stepMs,
    ...filtersPart(id),
    ...scrapePart(id),
  ]);
}

/** `idKey` without `stepMs`: every step of one query shares a family (Part B §3.1). */
export function familyKey(id: RangeIdentity): string {
  return JSON.stringify([
    id.tenant,
    id.scope,
    id.text,
    id.vars,
    id.rate,
    id.rangeMs,
    ...filtersPart(id),
    ...scrapePart(id),
  ]);
}

/** The request's filters of `id` (#193); no member with none. */
function filtersMember(id: RangeIdentity): { filters?: { key: string; value: string }[] } {
  if (id.filters === undefined || id.filters === '[]') return {};
  const pairs = JSON.parse(id.filters) as [string, string][];
  return { filters: pairs.map(([key, value]) => ({ key, value })) };
}

interface Segment {
  readonly seq: number;
  readonly idKey: string;
  readonly k0: number;
  readonly k1: number;
  readonly result: RangeResult;
  readonly bytes: number;
  readonly gen: number;
  readonly epoch: number;
  readonly anchorMs: number;
  /** Buckets that point at it; 0 → deleted. */
  refs: number;
  lastUse: number;
}

interface Ident {
  readonly idKey: string;
  readonly id: RangeIdentity;
  readonly family: string;
  readonly buckets: Map<number, Segment>;
  bypassed: boolean;
  /** A part had more series than `RangeView.most`: bypassed for such views, and for no others (a board's). */
  tooMany: boolean;
  /** `REFUSED_MS` after a refusal at the fixed length (#811); 0: none. */
  refusedUntil: number;
  /** A request but a layer's was refused for its cost: no flank, ladder or coarse pass before this time. */
  heavyUntil: number;
  /** The last refusal of any request for its cost: before `until` a layer fails with it, unasked (#819). */
  refusal: { readonly error: unknown; readonly until: number } | null;
  /** The series count of the last stored response (bounds later runs, §A.9). */
  series: number | null;
  /** Flanks and the ladder stop after an admission refusal, until the identity's view changes. */
  flanksStopped: boolean;
}

type Purpose = 'visible' | 'layer' | 'flank' | 'ladder' | 'coarse';
type Outcome =
  | { readonly kind: 'stored' }
  | { readonly kind: 'discarded' }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'bypass' }
  | { readonly kind: 'error'; readonly error: unknown };

interface JobState {
  readonly key: string;
  readonly ident: Ident;
  readonly run: Run;
  /** The oldest bucket a view asked it for; lower once a load waits for an older one. */
  need: number;
  /** A load past the lease waits for it: its volatile buckets replace the held ones (§4.5). */
  forced: boolean;
  readonly epoch: number;
  readonly anchorMs: number;
  readonly purpose: Purpose;
  cancelled: boolean;
  /** Its response's headers arrived (#562): a released visible pass is then kept, not aborted. */
  answering: boolean;
  /**
   * Kept on a release while answering (#562): the releasing owner and its view's key. It is
   * cancelled when that owner retains another view, when the last owner goes (the page left the
   * board or Explore), or by the scheduler when visible work needs its slot (`disposable`).
   */
  keptBy: { readonly owner: string; readonly vk: string } | null;
  /** Set when it settles. */
  outcome: Outcome | null;
  readonly done: Promise<Outcome>;
  settle(o: Outcome): void;
}

interface TenantScope {
  epoch: string;
  seq: number;
  confirmedAt: number;
  readonly retired: Set<string>;
  /** The lease was valid at the last `tick`. */
  live: boolean;
}

interface CachedAssembly {
  readonly sig: string;
  readonly a: Assembled;
  readonly bytes: number;
}

interface PendingFine {
  readonly vk: string;
  readonly timer: unknown;
  readonly cancel: () => void;
}

const abortError = (): DOMException => new DOMException('cancelled', 'AbortError');

/**
 * PulsusDB refused the query for its cost or ran out of time on it: its samples, memory and time grow
 * with the request's length.
 */
/** A request was too much for the source: shorter ones may not be. */
export const refusedForCost = (e: unknown): boolean =>
  isApiError(e, 'tooBroad') || (isApiError(e, 'timeout') && !(e instanceof StalledRequest));

const viewKey = (v: RangeView): string =>
  `${v.idKey}|${String(v.grid.startMs)}|${String(v.grid.endMs)}|${String(v.epoch)}|${String(v.anchorMs)}|${String(v.line)}`;

const runPoints = (r: Run): number => (r.k1 - r.k0) * BUCKET_STEPS;

export function createRangeStore(d: StoreDeps): RangeStore {
  const scheduler = d.scheduler ?? createScheduler();
  const now = d.now ?? Date.now;
  const random = d.random ?? Math.random;
  const timers = d.timers ?? {
    set: (f: () => void, ms: number): unknown => setTimeout(f, ms),
    clear: (h: unknown): void => {
      clearTimeout(h as ReturnType<typeof setTimeout>);
    },
  };
  const lengths = d.lengths ?? {
    buckets: (stepMs: number): number => RUN_BUCKETS.get(stepMs) ?? 1,
    pad: padOf,
    ladder: LADDER_MAX_REQUESTS,
  };
  const settleOf = (stepMs: number): number => settleMs(stepMs, lengths.pad(stepMs));
  /** The requests for buckets `ks` of a step, newest first. */
  const requestsFor = (ks: readonly number[], stepMs: number): Window[] =>
    windowsOf(ks, lengths.buckets(stepMs));
  /** A request at `stepMs` is longer than `v`'s window. */
  const longerThan = (stepMs: number, v: Pick<RangeView, 'grid'>): boolean =>
    (BUCKET_STEPS * lengths.buckets(stepMs) - 1 + lengths.pad(stepMs)) * stepMs >
    v.grid.endMs - v.grid.startMs;
  /** `v` takes the panel's single request (`RangeStore.bypassed`). */
  const isBypassed = (i: Ident, v: Pick<RangeView, 'grid' | 'most'>): boolean =>
    i.bypassed ||
    (i.tooMany && v.most !== undefined) ||
    (i.refusedUntil !== 0 && longerThan(i.id.stepMs, v));
  /** The ladder's levels that are prefetched. */
  const shortLadder = (v: RangeView): readonly LadderLevel[] =>
    ladderOf(v, v.widthPx).filter(
      (l) => requestsFor(bucketsOf(l.run), l.stepMs).length <= lengths.ladder,
    );

  const settled = (k: number, s: Segment): boolean =>
    bucketLastMs(k, s.result.stepMs) < s.anchorMs - settleOf(s.result.stepMs);

  const fresh = (k: number, s: Segment, v: { epoch: number; anchorMs: number }): boolean =>
    s.epoch === v.epoch && (settled(k, s) || s.anchorMs === v.anchorMs);

  /**
   * Fresh enough for a flank or the ladder: fresh, or fetched under the same refresh epoch at an
   * anchor at most `PREFETCH_MAX_AGE_MS` older (a relative refresh moved it).
   */
  const prefetchFresh = (k: number, s: Segment, v: { epoch: number; anchorMs: number }): boolean =>
    fresh(k, s, v) ||
    (s.epoch === v.epoch &&
      s.anchorMs <= v.anchorMs &&
      v.anchorMs - s.anchorMs <= PREFETCH_MAX_AGE_MS);

  const idents = new Map<string, Ident>();
  const families = new Map<string, Set<string>>();
  const tenants = new Map<string, TenantScope>();
  const owners = new Map<string, RangeView>();
  const jobs = new Map<string, JobState>();
  const listeners = new Map<string, Set<() => void>>();
  const assemblies = new Map<string, CachedAssembly>();
  const fills = new Map<string, { readonly sig: string; readonly a: Assembled }>();
  const fines = new Map<string, PendingFine>();
  const releasing = new Set<string>();
  /**
   * Owners released and not retained since, with a load outstanding: those loads stop retrying
   * aborted runs (#562). An owner leaves the set when it is retained again or its last load
   * settles, so ids of unmounted panels do not accumulate.
   */
  const released = new Set<string>();
  /** Loads outstanding per owner. */
  const loading = new Map<string, number>();
  const dropListeners = new Set<(tenant: string) => void>();
  let bytes = 0;
  let assemblyBytes = 0;
  let gen = 0;
  let segSeq = 0;
  let useSeq = 0;

  // The context gate (#562): an eager store is always open and armed.
  const gated = d.context === 'gated';
  let open = !gated;
  let armed = !gated;
  let quietTimer: unknown = null;
  let idleTimer: unknown = null;
  const contextListeners = new Set<() => void>();
  if (gated) scheduler.hold(true);

  const emit = (key: string): void => {
    const ls = listeners.get(key);
    if (ls === undefined) return;
    for (const cb of [...ls]) cb();
  };

  // ---------------------------------------------------------------------------------------------
  // Identities and segments

  const identOf = (id: RangeIdentity, idKey = identityKey(id)): Ident => {
    let i = idents.get(idKey);
    if (i === undefined) {
      i = {
        idKey,
        id,
        family: familyKey(id),
        buckets: new Map(),
        bypassed: false,
        tooMany: false,
        refusedUntil: 0,
        heavyUntil: 0,
        refusal: null,
        series: null,
        flanksStopped: false,
      };
      idents.set(idKey, i);
      let f = families.get(i.family);
      if (f === undefined) {
        f = new Set();
        families.set(i.family, f);
      }
      f.add(idKey);
    }
    return i;
  };

  const unref = (s: Segment): void => {
    s.refs--;
    if (s.refs === 0) bytes -= s.bytes;
  };

  const dropIdent = (i: Ident): void => {
    for (const s of new Set(i.buckets.values())) if (s.refs > 0) bytes -= s.bytes;
    i.buckets.clear();
    idents.delete(i.idKey);
    families.get(i.family)?.delete(i.idKey);
    for (const [k, c] of assemblies) {
      if (!k.startsWith(i.idKey)) continue;
      assemblyBytes -= c.bytes;
      assemblies.delete(k);
    }
    for (const k of fills.keys()) if (k.startsWith(i.idKey)) fills.delete(k);
  };

  // ---------------------------------------------------------------------------------------------
  // Scope and lease (§4.5)

  const scopeOf = (tenant: string): string => tenants.get(tenant)?.epoch ?? '';

  const leaseValid = (tenant: string): boolean => {
    const t = tenants.get(tenant);
    return t !== undefined && now() - t.confirmedAt < LEASE_MS;
  };

  const cancelJob = (j: JobState): void => {
    if (j.cancelled) return;
    j.cancelled = true;
    jobs.delete(j.key);
    scheduler.cancel(j.key);
    j.settle({ kind: 'aborted' });
  };

  const dropData = (tenant: string): void => {
    for (const j of [...jobs.values()]) if (j.ident.id.tenant === tenant) cancelJob(j);
    const dropped: string[] = [];
    for (const i of [...idents.values()]) {
      if (i.id.tenant !== tenant) continue;
      dropIdent(i);
      dropped.push(i.idKey);
    }
    for (const cb of [...dropListeners]) cb(tenant);
    for (const k of dropped) emit(k);
  };

  const observeScope = (tenant: string, sc: ScopeObservation, atMs: number): void => {
    const t = tenants.get(tenant);
    if (t === undefined) {
      tenants.set(tenant, {
        epoch: sc.epoch,
        seq: sc.seq,
        confirmedAt: atMs,
        retired: new Set(),
        live: now() - atMs < LEASE_MS,
      });
      // Anything held under another scope before the first observation goes.
      if ([...idents.values()].some((i) => i.id.tenant === tenant && i.id.scope !== sc.epoch)) {
        dropData(tenant);
      }
      emit(tenant);
      return;
    }
    if (t.retired.has(sc.epoch) || sc.seq < t.seq) return;
    if (sc.epoch === t.epoch) {
      const was = leaseValid(tenant);
      t.confirmedAt = Math.max(t.confirmedAt, atMs);
      t.seq = Math.max(t.seq, sc.seq);
      if (!was && leaseValid(tenant)) {
        t.live = true;
        emit(tenant);
      }
      return;
    }
    // A newer epoch: the old one is retired for the session and the tenant's data goes.
    t.retired.add(t.epoch);
    t.epoch = sc.epoch;
    t.seq = sc.seq;
    t.confirmedAt = atMs;
    t.live = leaseValid(tenant);
    dropData(tenant);
    emit(tenant);
  };

  /** A response without scope headers (stub mode, an old BFF) confirms the current epoch. */
  const confirm = (tenant: string, epoch: string, atMs: number): void => {
    const t = tenants.get(tenant);
    if (t === undefined) observeScope(tenant, { epoch, seq: 0 }, atMs);
    else if (t.epoch === epoch) observeScope(tenant, { epoch, seq: t.seq }, atMs);
  };

  // ---------------------------------------------------------------------------------------------
  // Wanted buckets and cancellation (§4.6)

  /** The buckets a view wants, by identity: visible ∪ flanks, and Part B's coarse and ladder. */
  const wantedOf = (v: RangeView): Map<string, Set<number>> => {
    const out = new Map<string, Set<number>>();
    const add = (idKey: string, r: Run): void => {
      let s = out.get(idKey);
      if (s === undefined) {
        s = new Set();
        out.set(idKey, s);
      }
      for (let k = r.k0; k < r.k1; k++) s.add(k);
    };
    add(v.idKey, v.visible);
    for (const f of v.flanks) add(v.idKey, f);
    if (v.line) {
      const c = coarseStep(v, v.widthPx);
      if (c !== null) {
        add(identityKey(atStep(v, c, v.windowMs)), {
          k0: bucketOf(v.grid.startMs, c),
          k1: bucketOf(v.grid.endMs, c) + 1,
        });
      }
      if (armed) {
        for (const l of shortLadder(v)) {
          add(identityKey(atStep(v, l.stepMs, l.factor * v.windowMs)), l.run);
        }
      }
    }
    return out;
  };

  const wantedAll = (): Map<string, Set<number>> => {
    const all = new Map<string, Set<number>>();
    for (const v of owners.values()) {
      for (const [k, s] of wantedOf(v)) {
        let t = all.get(k);
        if (t === undefined) {
          t = new Set();
          all.set(k, t);
        }
        for (const x of s) t.add(x);
      }
    }
    return all;
  };

  /**
   * Every job that brings no wanted bucket (one held fresh already isn't wanted of it) is
   * cancelled in the same call (T04-013, T07-010). On a release
   * (`onRelease`, #562), a visible pass (coarse or fine) whose response is already answering is
   * kept: it finishes into the store under the usual write and eviction rules, so a returning panel
   * reuses it instead of sending it again. A pass with no response yet is aborted as before, and a
   * view change (a pan, a zoom) still cancels its superseded passes (PRF-030).
   */
  const cancelUnwanted = (
    released: { readonly owner: string; readonly vk: string } | null = null,
  ): void => {
    const wanted = wantedAll();
    // No owner left: the page left the board or Explore, so nothing is kept (#562).
    const none = owners.size === 0;
    for (const j of [...jobs.values()]) {
      const w = wanted.get(j.ident.idKey);
      const keep =
        w !== undefined &&
        bucketsOf(j.run).some((k) => {
          const s = j.ident.buckets.get(k);
          return w.has(k) && (j.forced || s === undefined || !fresh(k, s, j));
        });
      if (keep) {
        // Wanted again (the panel returned): a later view change may cancel it as usual.
        unkeep(j);
        continue;
      }
      if (j.keptBy !== null && !none) continue;
      if (
        released !== null &&
        !none &&
        j.answering &&
        (j.purpose === 'visible' || j.purpose === 'coarse')
      ) {
        j.keptBy = released;
        scheduler.disposable(j.key, true);
        continue;
      }
      cancelJob(j);
    }
  };

  const unkeep = (j: JobState): void => {
    if (j.keptBy === null) return;
    j.keptBy = null;
    scheduler.disposable(j.key, false);
  };

  const pinned = (): Set<Segment> => {
    const out = new Set<Segment>();
    for (const [idKey, ks] of wantedAll()) {
      const i = idents.get(idKey);
      if (i === undefined) continue;
      for (const k of ks) {
        const s = i.buckets.get(k);
        if (s !== undefined) out.add(s);
      }
    }
    return out;
  };

  // ---------------------------------------------------------------------------------------------
  // Admission and writes (§4.2)

  /** Evicts unpinned segments, least recently used first, until `need` more bytes fit. */
  const makeRoom = (need: number): boolean => {
    if (bytes + need <= STORE_BYTES) return true;
    const pin = pinned();
    const free = new Set<Segment>();
    for (const i of idents.values()) {
      for (const s of i.buckets.values()) if (!pin.has(s)) free.add(s);
    }
    let freeable = 0;
    for (const s of free) freeable += s.bytes;
    if (bytes - freeable + need > STORE_BYTES) return false;
    for (const s of [...free].sort((a, b) => a.lastUse - b.lastUse)) {
      if (bytes + need <= STORE_BYTES) break;
      const i = idents.get(s.idKey);
      if (i === undefined) continue;
      for (const [k, x] of [...i.buckets]) {
        if (x !== s) continue;
        i.buckets.delete(k);
        unref(s);
      }
    }
    return bytes + need <= STORE_BYTES;
  };

  /**
   * Stores a run's answer: a copy that spans the buckets it replaces, so a refresh keeps only its
   * tail (#811). A bucket fetched by a newer request, or still fresh, is kept: a run is longer than
   * what it was sent for, and what is on screen doesn't change for it. A load past the lease asked
   * for its volatile buckets again though they count as fresh: those are replaced.
   */
  const write = (j: JobState, r: RangeResult, g: number): Outcome => {
    const i = j.ident;
    const { stepMs } = i.id;
    const points = runPoints(j.run) + lengths.pad(stepMs);
    const refuse = (): Outcome => {
      if (j.purpose === 'visible') {
        i.bypassed = true;
        return { kind: 'bypass' };
      }
      if (j.purpose === 'layer') return { kind: 'bypass' };
      i.flanksStopped = true;
      return { kind: 'discarded' };
    };
    // Only the highest of it came: what is held is whole.
    if (r.planned.top !== undefined) {
      i.tooMany = true;
      return { kind: 'bypass' };
    }
    if (
      r.stepMs !== stepMs ||
      r.startMs !== bucketStartMs(j.run.k0, stepMs) ||
      r.endMs !== bucketStartMs(j.run.k0, stepMs) + (points - 1) * stepMs ||
      r.series.some((s) => s.values.length !== points)
    ) {
      // Not the grid that was asked for: it cannot be stitched.
      return refuse();
    }
    const replaced = bucketsOf(j.run).filter((k) => {
      const cur = i.buckets.get(k);
      return (
        cur === undefined ||
        (g >= cur.gen &&
          j.epoch >= cur.epoch &&
          j.anchorMs >= cur.anchorMs &&
          (!fresh(k, cur, j) || (j.forced && k >= j.need && !settled(k, cur))))
      );
    });
    const span = (ks: readonly number[]): Run => ({ k0: ks[0] ?? 0, k1: (ks.at(-1) ?? -1) + 1 });
    const sizeOf = (x: Run): number => spanBytes(r.series.length, runPoints(x));
    const fits = (x: Run): boolean =>
      r.series.length * runPoints(x) <= HELD_CELLS && makeRoom(sizeOf(x));
    let ks = replaced;
    if (ks.length > 0 && !fits(span(ks))) {
      // Too large with the buckets only its length added: without them.
      ks = replaced.filter((k) => k >= j.need);
      if (ks.length > 0 && !fits(span(ks))) return refuse();
    }
    i.series = r.series.length;
    if (ks.length === 0) return { kind: 'stored' };
    const { k0, k1 } = span(ks);
    const seg: Segment = {
      seq: ++segSeq,
      idKey: i.idKey,
      k0,
      k1,
      result: stitch([{ k0, k1, result: r }], k0, k1, stepMs),
      bytes: sizeOf({ k0, k1 }),
      gen: g,
      epoch: j.epoch,
      anchorMs: j.anchorMs,
      refs: 0,
      lastUse: ++useSeq,
    };
    for (const k of ks) {
      const cur = i.buckets.get(k);
      if (cur !== undefined) unref(cur);
      i.buckets.set(k, seg);
      seg.refs++;
    }
    bytes += seg.bytes;
    return { kind: 'stored' };
  };

  // ---------------------------------------------------------------------------------------------
  // Jobs

  const jobKey = (i: Ident, r: Run, epoch: number, anchorMs: number): string =>
    `${i.idKey}|${String(r.k0)}|${String(r.k1)}|${String(epoch)}|${String(anchorMs)}`;

  /** A job of `i` in flight that will make bucket k fresh for `v`. */
  const coveringJob = (
    i: Ident,
    k: number,
    v: { epoch: number; anchorMs: number },
  ): JobState | null => {
    for (const j of jobs.values()) {
      if (j.ident !== i || k < j.run.k0 || k >= j.run.k1 || j.epoch !== v.epoch) continue;
      if (
        j.anchorMs === v.anchorMs ||
        bucketLastMs(k, i.id.stepMs) < j.anchorMs - settleOf(i.id.stepMs)
      ) {
        return j;
      }
    }
    return null;
  };

  /**
   * In `advance` only (flanks and ladder): a job of `i` in flight or queued for bucket k that makes
   * it prefetch-fresh for `v`: `coveringJob`'s rule, or the same epoch at an anchor at most
   * `PREFETCH_MAX_AGE_MS` older (a relative refresh tick moved it; #562).
   */
  const prefetchCovering = (
    i: Ident,
    k: number,
    v: { epoch: number; anchorMs: number },
  ): JobState | null => {
    for (const j of jobs.values()) {
      if (j.ident !== i || k < j.run.k0 || k >= j.run.k1 || j.epoch !== v.epoch) continue;
      if (
        j.anchorMs === v.anchorMs ||
        bucketLastMs(k, i.id.stepMs) < j.anchorMs - settleOf(i.id.stepMs) ||
        (j.anchorMs <= v.anchorMs && v.anchorMs - j.anchorMs <= PREFETCH_MAX_AGE_MS)
      ) {
        return j;
      }
    }
    return null;
  };

  // `advance` and `submit` call each other through stored responses.
  let advance: (v: RangeView) => void = () => undefined;

  /**
   * A run at a view's own step with a needed bucket that a retained view shows, whatever it was
   * first sent for: a wide panel's coarse pass can be a narrower panel's own run (and never its own
   * view's step).
   */
  const onScreen = (j: JobState): boolean => {
    for (const v of owners.values()) {
      if (v.idKey === j.ident.idKey && j.need < v.visible.k1 && j.run.k1 > v.visible.k0) {
        if (v.layer?.() !== false) return true;
      }
    }
    return false;
  };

  const submit = (
    i: Ident,
    r: Window,
    v: Pick<RangeView, 'epoch' | 'anchorMs' | 'widthPx' | 'most'>,
    cls: RangeClass,
    purpose: Purpose,
  ): JobState => {
    const key = jobKey(i, r, v.epoch, v.anchorMs);
    const existing = jobs.get(key);
    if (existing !== undefined) {
      scheduler.upgrade(key, cls);
      return existing;
    }
    // A newer job for the same run (epoch or anchor) cancels the older, unless a load waits for the
    // older one: a bucket it was asked for isn't held fresh (a tick during a slow cold load).
    const waitedFor = (j: JobState): boolean =>
      bucketsOf({ k0: j.need, k1: j.run.k1 }).some((k) => {
        const s = i.buckets.get(k);
        return !(s !== undefined && fresh(k, s, v)) && coveringJob(i, k, v) === j;
      });
    for (const j of [...jobs.values()]) {
      if (j.ident === i && j.run.k0 === r.k0 && j.run.k1 === r.k1 && !waitedFor(j)) cancelJob(j);
    }
    let settle: (o: Outcome) => void = () => undefined;
    const done = new Promise<Outcome>((res) => {
      settle = res;
    });
    const j: JobState = {
      key,
      ident: i,
      run: r,
      need: r.need,
      forced: false,
      epoch: v.epoch,
      anchorMs: v.anchorMs,
      purpose,
      cancelled: false,
      answering: false,
      keptBy: null,
      outcome: null,
      done,
      settle: (o) => {
        j.outcome ??= o;
        settle(o);
      },
    };
    jobs.set(key, j);
    const id = i.id;
    scheduler.submit({
      key,
      cls,
      // A kept pass dropped for visible work (#562): settled as aborted.
      onDropped: () => {
        cancelJob(j);
      },
      run: async (signal, priority) => {
        // `gen` is taken when the job starts (§4.2).
        const g = ++gen;
        let res: RangeResult;
        let refusal: unknown = null;
        try {
          // Bounded: a stalled job settles as a `timeout` error, so it never covers its
          // buckets for good.
          // A refused one (429) keeps its slot and is sent again while it is on screen (#812): for
          // the buckets a view needs of it, not for the others its fixed length adds (#811). A
          // coarse pass is not on screen: the fine one is sent.
          res = await whenFree(
            signal,
            () => !j.cancelled && onScreen(j),
            () =>
              withTimeout(signal, (s) =>
                d.api.queryRange(
                  id.tenant,
                  {
                    query: id.text,
                    fromMs: bucketStartMs(r.k0, id.stepMs),
                    toMs: bucketLastMs(r.k1 - 1, id.stepMs) + lengths.pad(id.stepMs) * id.stepMs,
                    widthPx: Math.min(10_000, Math.max(1, Math.round(v.widthPx))),
                    vars: Object.fromEntries(JSON.parse(id.vars) as [string, string][]),
                    ...filtersMember(id),
                    rate: id.rate,
                    stepMs: id.stepMs,
                    ...(id.scrapeMs === undefined ? {} : { scrapeMs: id.scrapeMs }),
                    ...(id.rangeMs === null ? {} : { rangeMs: id.rangeMs }),
                    ...(v.most === undefined ? {} : { top: v.most }),
                    priority,
                    onHeaders: () => {
                      if (!signal.aborted) j.answering = true;
                    },
                  },
                  s,
                ),
              ),
            {
              random,
              timers,
              onRefused: (e) => {
                refusal = e;
                // The refusal's headers are not the start of an answer (#562).
                j.answering = false;
                if (e.scope !== null) observeScope(id.tenant, e.scope, now());
              },
            },
          );
        } catch (e) {
          // Cancelled: settled already. Preempted: the scheduler runs it again.
          if (j.cancelled || signal.aborted) return;
          jobs.delete(key);
          // A refusal whose wait ended was observed when it came.
          if (isApiError(e) && e !== refusal && e.scope !== null) {
            observeScope(id.tenant, e.scope, now());
          }
          if (isApiError(e, 'scopeDenied')) store.dropTenant(id.tenant);
          if (refusedForCost(e)) {
            const until = now() + REFUSED_MS;
            i.refusal = { error: e, until };
            if (j.purpose !== 'layer') i.heavyUntil = until;
          }
          j.settle({ kind: 'error', error: e });
          emit(i.idKey);
          return;
        }
        // An aborted job's response is never stored (§4.2).
        if (j.cancelled || signal.aborted) return;
        jobs.delete(key);
        if (res.scope !== undefined && res.scope !== null) {
          observeScope(id.tenant, res.scope, now());
        } else confirm(id.tenant, id.scope, now());
        if (idents.get(i.idKey) !== i || (res.scope != null && res.scope.epoch !== id.scope)) {
          // Another scope's data is never stored (§4.5).
          j.settle({ kind: 'discarded' });
          return;
        }
        const o = write(j, res, g);
        j.settle(o);
        emit(i.idKey);
        for (const w of [...owners.values()]) {
          if (w.idKey === i.idKey || familyKey(w.id) === i.family) {
            if (w.idKey !== i.idKey) emit(w.idKey);
            advance(w);
          }
        }
      },
    });
    return j;
  };

  /**
   * The flanks of a line view whose visible run is fresh (an `answered` view's is read first), then, once armed, its ladder (Part B,
   * #562). A relative refresh does not refetch them: their buckets are kept while
   * `prefetchFresh`, and a job in flight at an anchor up to `PREFETCH_MAX_AGE_MS` older covers its
   * buckets (`prefetchCovering`).
   */
  advance = (v: RangeView): void => {
    if (!v.line || !leaseValid(v.id.tenant) || v.id.scope !== scopeOf(v.id.tenant)) return;
    const i = v.answered === true ? identOf(v.id, v.idKey) : idents.get(v.idKey);
    if (i === undefined || isBypassed(i, v) || i.flanksStopped) return;
    const missing = bucketsOf(v.visible).filter((k) => {
      const s = i.buckets.get(k);
      return s === undefined || !fresh(k, s, v);
    });
    if (missing.length > 0) {
      if (v.answered !== true || now() < i.heavyUntil) return;
      const need = missing.filter((k) => prefetchCovering(i, k, v) === null);
      for (const r of requestsFor(need, v.id.stepMs)) submit(i, r, v, 'prefetch', 'flank');
      return;
    }
    let flanksDone = true;
    for (const f of v.flanks) {
      const need: number[] = [];
      for (let k = f.k0; k < f.k1; k++) {
        const s = i.buckets.get(k);
        if (s !== undefined && prefetchFresh(k, s, v)) continue;
        flanksDone = false;
        if (prefetchCovering(i, k, v) === null) need.push(k);
      }
      if (now() < i.heavyUntil) continue;
      for (const r of requestsFor(need, v.id.stepMs)) {
        const asked = { k0: r.need, k1: r.k1 };
        if (i.series !== null && i.series * runPoints(asked) > HELD_CELLS) continue;
        submit(i, r, v, 'prefetch', 'flank');
      }
    }
    if (!flanksDone || !armed) return;
    for (const l of shortLadder(v)) {
      if (i.series !== null && i.series * runPoints(l.run) > HELD_CELLS) continue;
      const li = identOf(atStep(v, l.stepMs, l.factor * v.windowMs));
      if (li.bypassed || li.flanksStopped || now() < li.heavyUntil) continue;
      const need = bucketsOf(l.run).filter((k) => {
        const s = li.buckets.get(k);
        return !(s !== undefined && prefetchFresh(k, s, v)) && prefetchCovering(li, k, v) === null;
      });
      for (const r of requestsFor(need, l.stepMs)) submit(li, r, v, 'background', 'ladder');
    }
  };

  // ---------------------------------------------------------------------------------------------
  // Assembly (§4.4)

  const unionSeries = (i: Ident, a: number, b: number): number => {
    const keys = new Set<string>();
    const segs = new Set<Segment>();
    for (let k = a; k < b; k++) {
      const s = i.buckets.get(k);
      if (s !== undefined) segs.add(s);
    }
    for (const s of segs) for (const x of s.result.series) keys.add(x.key);
    return keys.size;
  };

  /** The held run: the visible run plus contiguous held flank buckets, trimmed outermost first. */
  const heldRun = (v: RangeView, i: Ident): Run => {
    let k0 = v.visible.k0;
    let k1 = v.visible.k1;
    const left = v.flanks.find((f) => f.k1 === v.visible.k0);
    const right = v.flanks.find((f) => f.k0 === v.visible.k1);
    if (left !== undefined) while (k0 > left.k0 && i.buckets.has(k0 - 1)) k0--;
    if (right !== undefined) while (k1 < right.k1 && i.buckets.has(k1)) k1++;
    const fits = (a: number, b: number): boolean => {
      const n = unionSeries(i, a, b);
      const pts = (b - a) * BUCKET_STEPS;
      if (n * pts > HELD_CELLS) return false;
      const single = i.buckets.get(a);
      if (single !== undefined && single.k0 === a && single.k1 === b) return true;
      const prev = assemblies.get(`${i.idKey}|${String(a)}|${String(b)}`)?.bytes ?? 0;
      return assemblyBytes - prev + spanBytes(n, pts) <= ASSEMBLY_BYTES;
    };
    while ((k0 < v.visible.k0 || k1 > v.visible.k1) && !fits(k0, k1)) {
      if (v.visible.k0 - k0 >= k1 - v.visible.k1) k0++;
      else k1--;
    }
    return { k0, k1 };
  };

  const staleOf = (v: RangeView, i: Ident, h: Run): TimeWindow[] => {
    const out: TimeWindow[] = [];
    for (let k = h.k0; k < h.k1; k++) {
      const s = i.buckets.get(k);
      if (s === undefined || fresh(k, s, v)) continue;
      const fromMs = bucketStartMs(k, v.id.stepMs);
      const toMs = bucketLastMs(k, v.id.stepMs);
      const last = out.at(-1);
      if (last !== undefined && last.toMs + v.id.stepMs === fromMs) {
        out[out.length - 1] = { fromMs: last.fromMs, toMs };
      } else out.push({ fromMs, toMs });
    }
    return out;
  };

  const assemble = (v: RangeView, i: Ident): Assembled => {
    const h = heldRun(v, i);
    const parts: { k0: number; k1: number; seg: Segment }[] = [];
    for (let k = h.k0; k < h.k1; k++) {
      const s = i.buckets.get(k);
      if (s === undefined) throw new Error('range store: a held bucket is missing');
      s.lastUse = ++useSeq;
      const last = parts.at(-1);
      if (last?.seg === s) last.k1 = k + 1;
      else parts.push({ k0: k, k1: k + 1, seg: s });
    }
    const stale = staleOf(v, i, h);
    const sig = [
      parts.map((p) => `${String(p.seg.seq)}:${String(p.k0)}-${String(p.k1)}`).join(','),
      JSON.stringify(stale),
      String(v.grid.startMs),
      String(v.grid.endMs),
      scopeOf(v.id.tenant),
    ].join('|');
    const ak = `${i.idKey}|${String(h.k0)}|${String(h.k1)}`;
    const cached = assemblies.get(ak);
    if (cached?.sig === sig) return cached.a;
    const only = parts.length === 1 ? parts[0] : undefined;
    let held: RangeResult;
    let size = 0;
    if (only !== undefined && only.seg.k0 === h.k0 && only.seg.k1 === h.k1) {
      // One segment is the held span: its series by identity (by reference on MT, ADR-0034).
      held = only.seg.result;
    } else {
      held = stitch(
        parts.map((p) => ({ k0: p.k0, k1: p.k1, result: p.seg.result })),
        h.k0,
        h.k1,
        v.id.stepMs,
      );
      size = spanBytes(held.series.length, (h.k1 - h.k0) * BUCKET_STEPS);
    }
    const kEnd = bucketOf(v.grid.endMs, v.id.stepMs);
    const visibleParts = parts.filter((p) => p.k1 > v.visible.k0 && p.k0 < v.visible.k1);
    const end =
      (parts.find((p) => kEnd >= p.k0 && kEnd < p.k1) ?? parts.at(-1))?.seg.result ?? held;
    const completeness = mergeCompleteness(
      visibleParts.map((p) => p.seg.result),
      end,
    );
    const a: Assembled = {
      held,
      visible: slice(held, v.grid.startMs, v.grid.endMs, completeness, end.planned),
      fit: { fromMs: v.grid.startMs, toMs: v.grid.endMs },
      stale,
      rank: 1,
      vsig: `${visibleParts.map((p) => `${String(p.seg.seq)}:${String(p.k0)}-${String(p.k1)}`).join(',')}|${JSON.stringify(stale.filter((w) => w.toMs >= v.grid.startMs && w.fromMs <= v.grid.endMs))}`,
    };
    if (cached !== undefined) assemblyBytes -= cached.bytes;
    assemblies.set(ak, { sig, a, bytes: size });
    assemblyBytes += size;
    return a;
  };

  /** Assemblies of spans no retained view holds go. */
  const gcAssemblies = (): void => {
    const live = new Set<string>();
    for (const v of owners.values()) {
      const i = idents.get(v.idKey);
      if (i === undefined) continue;
      const h = heldRun(v, i);
      live.add(`${i.idKey}|${String(h.k0)}|${String(h.k1)}`);
    }
    for (const [k, c] of assemblies) {
      if (live.has(k)) continue;
      assemblyBytes -= c.bytes;
      assemblies.delete(k);
    }
  };

  const allHeld = (v: RangeView, i: Ident): boolean =>
    bucketsOf(v.visible).every((k) => i.buckets.has(k));

  /** A cached read: only under the current epoch and a valid lease (§4.5). */
  const readable = (v: RangeView): boolean =>
    leaseValid(v.id.tenant) && v.id.scope === scopeOf(v.id.tenant);

  const peek = (v: RangeView): Assembled | null => {
    if (!readable(v)) return null;
    const i = idents.get(v.idKey);
    if (i === undefined || i.bypassed || !allHeld(v, i)) return null;
    return assemble(v, i);
  };

  const peekFilled = (v: RangeView): Assembled | null => {
    const p = peek(v);
    if (p !== null) return p;
    if (!readable(v)) return null;
    const i = idents.get(v.idKey);
    if (i?.bypassed === true) return null;
    const own = new Map<number, RangeResult>();
    if (i !== undefined) {
      for (let k = v.visible.k0; k < v.visible.k1; k++) {
        const s = i.buckets.get(k);
        if (s !== undefined) own.set(k, s.result);
      }
    }
    const others: StepSource[] = [];
    const sigs: string[] = [];
    for (const idKey of families.get(familyKey(v.id)) ?? []) {
      const o = idents.get(idKey);
      if (o === undefined || o === i || o.buckets.size === 0) continue;
      const m = new Map<number, RangeResult>();
      for (const [k, s] of o.buckets) m.set(k, s.result);
      others.push({ stepMs: o.id.stepMs, buckets: m });
      sigs.push(`${idKey}:${[...new Set(o.buckets.values())].map((s) => String(s.seq)).join('.')}`);
    }
    if (own.size === 0 && others.length === 0) return null;
    const sig = `${[...own.values()].map((r) => r.startMs).join('.')}|${sigs.join(',')}`;
    const vk = viewKey(v);
    const c = fills.get(vk);
    if (c?.sig === sig) return c.a;
    const f = fillRange({
      stepMs: v.id.stepMs,
      k0: v.visible.k0,
      k1: v.visible.k1,
      own,
      others,
      fromMs: v.grid.startMs,
      toMs: v.grid.endMs,
    });
    if (own.size === 0 && f.sources.every((s) => s === null)) return null;
    const ts = f.result.series[0]?.timestamps ?? new Float64Array(0);
    let lo = 0;
    while (lo < ts.length && (ts[lo] ?? 0) < v.grid.startMs) lo++;
    let hi = lo;
    while (hi < ts.length && (ts[hi] ?? 0) <= v.grid.endMs) hi++;
    const visibleSeries = f.result.series
      .map((s, si) => ({ s, m: f.result.absent?.[si] ?? null }))
      .filter(({ m }) => m === null || m.subarray(lo, hi).some((x) => x === 0))
      .map(({ s }) => ({
        ...s,
        timestamps: s.timestamps.subarray(lo, hi),
        values: s.values.subarray(lo, hi),
      }));
    const r = f.result;
    const a: Assembled = {
      held: r,
      visible: {
        planned: r.planned,
        startMs: v.grid.startMs,
        endMs: v.grid.endMs,
        stepMs: r.stepMs,
        series: visibleSeries,
        completeness: r.completeness,
      },
      fit: { fromMs: v.grid.startMs, toMs: v.grid.endMs },
      stale: [],
      rank: f.rank,
      vsig: `fill|${sig}`,
      partial: true,
    };
    fills.set(vk, { sig, a });
    if (fills.size > 256) {
      const first = fills.keys().next().value;
      if (first !== undefined) fills.delete(first);
    }
    return a;
  };

  // ---------------------------------------------------------------------------------------------
  // Load (§4.1, §4.3; Part B §4.1)

  /** The outcomes of `js` once all have settled, or those so far as soon as `enough` holds. */
  const settledOf = async (
    js: readonly JobState[],
    signal: AbortSignal | undefined,
    enough: () => boolean,
  ): Promise<Outcome[]> => {
    if (signal?.aborted === true) throw abortError();
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        reject(abortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      let left = js.length;
      for (const j of js) {
        void j.done.then(() => {
          left--;
          if (left > 0 && !enough()) return;
          signal?.removeEventListener('abort', onAbort);
          resolve();
        });
      }
    });
    return js.flatMap((j) => (j.outcome === null ? [] : [j.outcome]));
  };

  const clearFine = (owner: string): void => {
    const f = fines.get(owner);
    if (f === undefined) return;
    timers.clear(f.timer);
    fines.delete(owner);
    f.cancel();
  };

  /** Part B: a cold line view's fine run waits 120 ms behind the coarse paint (T07-011). */
  const debounced = (owner: string, v: RangeView, signal: AbortSignal | undefined): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      clearFine(owner);
      const vk = viewKey(v);
      const onAbort = (): void => {
        if (fines.get(owner)?.vk === vk) clearFine(owner);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = timers.set(() => {
        signal?.removeEventListener('abort', onAbort);
        fines.delete(owner);
        const o = owners.get(owner);
        if (o !== undefined && viewKey(o) !== vk) reject(abortError());
        else resolve();
      }, COARSE_DEBOUNCE_MS);
      fines.set(owner, {
        vk,
        timer,
        cancel: () => {
          signal?.removeEventListener('abort', onAbort);
          reject(abortError());
        },
      });
    });

  /**
   * The fine windows of a cold load wait behind `first` (the coarse pass, or the newest fine
   * window in its place) for the debounce. A failed one fails the load at once (its error is the
   * panel's), as today's single request does; what waits goes with it. A refused one doesn't (429, or
   * too heavy at a length that the window doesn't need): the fine windows are sent.
   */
  const behind = async (
    owner: string,
    v: RangeView,
    signal: AbortSignal | undefined,
    first: readonly JobState[],
  ): Promise<void> => {
    const failed = first.map((j) =>
      j.done.then((o) => {
        if (o.kind === 'error' && !isApiError(o.error, 'busy') && !refusedAtLength(j, v)) {
          throw o.error;
        }
        return new Promise<void>(() => undefined);
      }),
    );
    try {
      await Promise.race([debounced(owner, v, signal), ...failed]);
    } catch (e) {
      if (fines.get(owner)?.vk === viewKey(v)) clearFine(owner);
      // Released because another view's request was refused: this one falls back too.
      const i = idents.get(v.idKey);
      if (signal?.aborted !== true && i !== undefined && isBypassed(i, v)) throw new StoreBypass();
      throw e;
    }
  };

  /** The visible buckets alone are more than one view may hold, by the series of those held. */
  const overLimit = (i: Ident, v: RangeView): boolean =>
    unionSeries(i, v.visible.k0, v.visible.k1) * runPoints(v.visible) > HELD_CELLS;

  /** `j` was refused for its cost, and is longer than `v`'s window needs; a layer fails instead. */
  const refusedAtLength = (j: JobState, v: RangeView): boolean =>
    v.layer === undefined &&
    j.outcome?.kind === 'error' &&
    refusedForCost(j.outcome.error) &&
    longerThan(j.ident.id.stepMs, v);

  const bypass = (i: Ident, v: RangeView): never => {
    if (v.layer === undefined && !(i.tooMany && v.most !== undefined)) {
      i.bypassed = true;
      emit(i.idKey);
    }
    throw new StoreBypass();
  };

  const load = async (owner: string, v: RangeView, signal?: AbortSignal): Promise<Assembled> => {
    loading.set(owner, (loading.get(owner) ?? 0) + 1);
    try {
      return await loadView(owner, v, signal);
    } finally {
      const n = (loading.get(owner) ?? 1) - 1;
      if (n > 0) loading.set(owner, n);
      else {
        loading.delete(owner);
        released.delete(owner);
      }
    }
  };

  const loadView = async (
    owner: string,
    v: RangeView,
    signal?: AbortSignal,
  ): Promise<Assembled> => {
    const tenant = v.id.tenant;
    // Past the lease, the visible run is fetched before any cached paint (§4.5).
    let forced = !leaseValid(tenant);
    let coarseDone = false;
    // The coarse pass is interactive (Part B §4.1): its error before the fine pass is the panel's.
    const coarseJobs: JobState[] = [];
    for (let attempt = 0; attempt < LOAD_ATTEMPTS; attempt++) {
      if (signal?.aborted === true) throw abortError();
      if (tenants.has(tenant) && v.id.scope !== scopeOf(tenant)) throw abortError();
      const i = identOf(v.id, v.idKey);
      if (isBypassed(i, v)) throw new StoreBypass();
      const visible = bucketsOf(v.visible);
      const stale = forced
        ? visible
        : visible.filter((k) => {
            const s = i.buckets.get(k);
            return s === undefined || !fresh(k, s, v);
          });
      if (stale.length === 0) {
        const a = peek(v);
        if (a !== null) {
          advance(v);
          return a;
        }
        forced = true;
        continue;
      }
      if (overLimit(i, v)) bypass(i, v);
      const waiting: JobState[] = [];
      const need: number[] = [];
      for (const k of stale) {
        // A job in flight answers after the lease expired too: its response renews it (§4.5).
        const j = coveringJob(i, k, v);
        if (j === null) need.push(k);
        else {
          j.need = Math.min(j.need, k);
          scheduler.upgrade(j.key, 'interactive');
          if (!waiting.includes(j)) waiting.push(j);
        }
      }
      if (v.layer !== undefined && need.length > 0 && i.refusal !== null) {
        if (now() < i.refusal.until) throw i.refusal.error;
      }
      let requests = requestsFor(need, v.id.stepMs);
      // The newest window first; the others go behind every panel's newest (#811).
      let cls: RangeClass = 'interactive';
      if (
        !coarseDone &&
        v.line &&
        waiting.length === 0 &&
        visible.every((k) => !i.buckets.has(k))
      ) {
        // Cold (Part B §4.1): coarse first unless the family fills every missing bucket.
        coarseDone = true;
        const c = coarseStep(v, v.widthPx);
        if (c !== null && !fullyFilled(v)) {
          const ci = identOf(atStep(v, c, v.windowMs));
          const cr = { k0: bucketOf(v.grid.startMs, c), k1: bucketOf(v.grid.endMs, c) + 1 };
          const coarse = requestsFor(bucketsOf(cr), c);
          const [newest, ...others] = requests;
          if (newest !== undefined && coarse.length >= 2 && coarse.length >= others.length + 1) {
            // The coarse pass would cost as many requests as the fine one: the newest fine window
            // is sent in its place, at its priority (#811, PRF-027).
            const first = submit(i, newest, v, 'interactive', 'visible');
            waiting.push(first);
            requests = others;
            if (others.length > 0) await behind(owner, v, signal, [first]);
            if (first.outcome?.kind === 'bypass' || overLimit(i, v)) bypass(i, v);
          } else {
            if (!ci.bypassed && now() >= ci.heavyUntil) {
              for (const r of coarse) coarseJobs.push(submit(ci, r, v, 'interactive', 'coarse'));
            }
            await behind(owner, v, signal, coarseJobs);
          }
          cls = 'refine';
        }
      }
      for (const r of requests) {
        waiting.push(submit(i, r, v, cls, v.layer === undefined ? 'visible' : 'layer'));
        cls = 'refine';
      }
      if (forced) for (const j of waiting) j.forced = true;
      // An older request the load began to wait for may fail or stall when a newer one has brought
      // everything. A load past the lease waits for them all: what is held doesn't count yet.
      const complete = (): boolean => !forced && store.fresh(v);
      const outcomes = await settledOf(
        waiting,
        signal,
        () => complete() || waiting.some((j) => refusedAtLength(j, v)),
      );
      if (overLimit(i, v)) bypass(i, v);
      if (complete()) continue;
      if (waiting.some((j) => refusedAtLength(j, v))) {
        // Shorter, the query may pass: the panel's single request asks for the window alone, which
        // is of one level too. For a while, as each new try costs a heavy query.
        i.refusedUntil = now() + REFUSED_MS;
        emit(i.idKey);
        throw new StoreBypass('range store: refused at the fixed length');
      }
      // Another view's request was refused, and this one's was cancelled with its release.
      if (isBypassed(i, v)) throw new StoreBypass();
      // The coarse pass was only a placeholder: with the fine answers here its error says nothing.
      for (const o of outcomes) {
        if (o.kind === 'error') throw o.error;
        if (o.kind === 'bypass') throw new StoreBypass();
      }
      if (outcomes.some((o) => o.kind === 'aborted')) {
        const mine = owners.get(owner);
        if (mine !== undefined && viewKey(mine) !== viewKey(v)) throw abortError();
        // Released (scrolled out, unmounted): its aborted run is not sent again while the panel is
        // away (#562). The load ends with what is held, the rank 0 fill (a returning panel sees
        // `fresh` false and loads again), or with an abort when nothing is held.
        if (mine === undefined && released.has(owner)) {
          const f = peekFilled(v);
          if (f !== null) return f;
          throw abortError();
        }
      }
      forced = false;
    }
    const a = peek(v);
    if (a !== null) return a;
    throw abortError();
  };

  /** Every missing visible bucket of `v` is filled from another step (no gap). */
  const fullyFilled = (v: RangeView): boolean => {
    const i = idents.get(v.idKey);
    const own = new Map<number, RangeResult>();
    if (i !== undefined) {
      for (let k = v.visible.k0; k < v.visible.k1; k++) {
        const s = i.buckets.get(k);
        if (s !== undefined) own.set(k, s.result);
      }
    }
    const others: StepSource[] = [];
    for (const idKey of families.get(familyKey(v.id)) ?? []) {
      const o = idents.get(idKey);
      if (o === undefined || o === i || o.buckets.size === 0) continue;
      const m = new Map<number, RangeResult>();
      for (const [k, s] of o.buckets) m.set(k, s.result);
      others.push({ stepMs: o.id.stepMs, buckets: m });
    }
    const f = fillRange({ stepMs: v.id.stepMs, k0: v.visible.k0, k1: v.visible.k1, own, others });
    return f.sources.every((s) => s !== null);
  };

  // ---------------------------------------------------------------------------------------------
  // The context gate (#562, ADR-0075)

  const notifyContext = (): void => {
    for (const cb of [...contextListeners]) cb();
  };

  const clearTimer = (h: unknown): null => {
    if (h !== null) timers.clear(h);
    return null;
  };

  const armLadder = (): void => {
    if (armed) return;
    armed = true;
    idleTimer = clearTimer(idleTimer);
    notifyContext();
    for (const v of [...owners.values()]) advance(v);
  };

  const startIdle = (): void => {
    if (armed || idleTimer !== null) return;
    idleTimer = timers.set(() => {
      idleTimer = null;
      armLadder();
    }, LADDER_IDLE_MS);
  };

  const setForeground = (busy: boolean): void => {
    if (!gated) return;
    if (busy) {
      quietTimer = clearTimer(quietTimer);
      idleTimer = clearTimer(idleTimer);
      if (open) {
        open = false;
        scheduler.hold(true);
        notifyContext();
      }
      return;
    }
    // A repeated `false` does not restart a pending quiet timer.
    if (open || quietTimer !== null) return;
    quietTimer = timers.set(() => {
      quietTimer = null;
      open = true;
      scheduler.hold(false);
      notifyContext();
      startIdle();
    }, CONTEXT_QUIET_MS);
  };

  /** The last owner went: the ladder waits for the next gesture or idle period. */
  const disarm = (): void => {
    if (!gated) return;
    idleTimer = clearTimer(idleTimer);
    if (!armed) return;
    armed = false;
    notifyContext();
  };

  // ---------------------------------------------------------------------------------------------
  // The store

  const store: RangeStore = {
    load,
    retain(owner, v) {
      releasing.delete(owner);
      released.delete(owner);
      const prev = owners.get(owner);
      owners.set(owner, v);
      if (prev !== undefined && viewKey(prev) !== viewKey(v)) {
        if (fines.get(owner)?.vk !== viewKey(v)) clearFine(owner);
        const i = idents.get(v.idKey);
        if (i !== undefined && prev.idKey !== v.idKey) i.flanksStopped = false;
      }
      // A pass kept for this owner's earlier view is superseded by another view (#562).
      const vk = viewKey(v);
      for (const j of jobs.values()) {
        if (j.keptBy?.owner === owner && j.keptBy.vk !== vk) unkeep(j);
      }
      cancelUnwanted();
      // A view served from held data sends no fetch, so no close and open would start the timer.
      if (gated && open) startIdle();
      advance(v);
      gcAssemblies();
    },
    release(owner) {
      // A StrictMode replay (cleanup, then setup) retains again in the same task: no cancel.
      releasing.add(owner);
      queueMicrotask(() => {
        if (!releasing.has(owner)) return;
        releasing.delete(owner);
        const was = owners.get(owner);
        owners.delete(owner);
        if (loading.has(owner)) released.add(owner);
        clearFine(owner);
        if (owners.size === 0) disarm();
        cancelUnwanted(was === undefined ? null : { owner, vk: viewKey(was) });
        gcAssemblies();
      });
    },
    peek,
    peekFilled,
    staleSpans(v) {
      if (!readable(v)) return '[]';
      const i = idents.get(v.idKey);
      if (i === undefined || !allHeld(v, i)) return '[]';
      const s = staleOf(v, i, heldRun(v, i));
      return s.length === 0 ? '[]' : JSON.stringify(s);
    },
    fresh(v) {
      if (!readable(v)) return false;
      const i = idents.get(v.idKey);
      if (i === undefined) return false;
      return bucketsOf(v.visible).every((k) => {
        const s = i.buckets.get(k);
        return s !== undefined && fresh(k, s, v);
      });
    },
    bypassed(v) {
      const i = idents.get(v.idKey);
      return i !== undefined && isBypassed(i, v);
    },
    scopeOf,
    leaseValid,
    observeScope,
    dropTenant(tenant) {
      dropData(tenant);
      emit(tenant);
    },
    tick() {
      for (const [tenant, t] of tenants) {
        const live = leaseValid(tenant);
        if (t.live && !live) {
          t.live = false;
          emit(tenant);
        } else if (live) t.live = true;
      }
      for (const i of [...idents.values()]) {
        if (i.refusedUntil === 0 || now() < i.refusedUntil) continue;
        i.refusedUntil = 0;
        emit(i.idKey);
      }
    },
    onDrop(cb) {
      dropListeners.add(cb);
      return () => {
        dropListeners.delete(cb);
      };
    },
    now,
    subscribe(key, cb) {
      let ls = listeners.get(key);
      if (ls === undefined) {
        ls = new Set();
        listeners.set(key, ls);
      }
      ls.add(cb);
      return () => {
        ls.delete(cb);
        if (ls.size === 0) listeners.delete(key);
      };
    },
    stats() {
      let pinnedBytes = 0;
      for (const s of pinned()) pinnedBytes += s.bytes;
      return {
        bytes,
        pinnedBytes,
        assemblyBytes,
        inFlight: scheduler.stats().inFlight,
        released: released.size,
      };
    },
    scheduler,
    enabled: d.enabled ?? true,
    setForeground,
    armLadder,
    context: () => ({ open, ladder: armed }),
    onContext(cb) {
      contextListeners.add(cb);
      return () => {
        contextListeners.delete(cb);
      };
    },
  };
  return store;
}

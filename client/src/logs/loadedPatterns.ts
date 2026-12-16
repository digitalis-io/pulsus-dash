/**
 * The loaded source (T26-041, T26-044, T26-049, T26-052; #377 §3.3, §4): a pager's `PatternIndex`
 * over its held rows and, per baseline, the statuses of its templates from the patterns route's
 * `templates` calls. Made once per pager, the first time Patterns shows its `pipeline` answer
 * (`PatternCache.loaded`), and disposed with the pager. It subscribes to the pager and prunes the
 * index on every change, so an evicted page is dropped while Lines is shown; the scan itself is
 * stepped by `useLoadedPatterns` while Patterns is shown.
 *
 * Status calls (§4.2), one clock per pager: for the shown baseline, once the scan is complete, at
 * most one call in flight (any baseline) and send times at least `STATUS_GAP_MS` apart (else one
 * timer for the rest), the first `STATUS_BATCH` templates without a status in Care order. A
 * `statuses` answer of the batch's length records them (an empty baseline makes every present and
 * later template `seen` and ends the calls); another kind or length, or a rejection, is the
 * baseline's `error` until Retry, and `failed` (no badges) until a retried answer is accepted, or
 * until a pass finds no held template left to check (its batch was evicted). A template whose slot is freed loses its statuses (it is asked
 * again if it returns), and an answer for it sent before is dropped. Each call is bounded by
 * `withTimeout`; `dispose()` aborts it. The browser never reads the query (ADR-0021): the route's
 * `pipeline` answer decides the source. Main thread; in the lazy `PatternList` chunk.
 */
import { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { Api } from '../api/Api';
import type { PatternBaseline, PatternsResult, PatternStatus } from '../api/types';
import { withTimeout } from '../data/requestTimeout';
import type { LogPager } from './logPager';
import { patternsRequest } from './patternCache';
import { PatternIndex } from './patternIndex';
import { sortPatterns, type ListRow } from './patterns';
import { PUBLISH_MS, SLICE_MS, STEP_ROWS } from './useLineFilter';

export const STATUS_BATCH = 200;
export const STATUS_GAP_MS = 2000;

export type StatusPhase = 'idle' | 'checking' | 'error';

export interface BaselineStatuses {
  readonly statuses: ReadonlyMap<string, PatternStatus>;
  readonly phase: StatusPhase;
  readonly baselineEmpty: boolean;
  /** A status call failed and no retry has succeeded since: no badges for this baseline (T26-049).
   *  Set with `error`; kept while Retry waits and flies; cleared by an accepted answer. */
  readonly failed: boolean;
  /** Templates whose status is `unverified`. */
  readonly unverified: number;
  /** Templates without a status. */
  readonly pending: number;
}

/** A baseline's statuses. */
interface Entry {
  readonly statuses: Map<string, PatternStatus>;
  /** The scheduler's phase. */
  phase: StatusPhase;
  /** The unresolved failure, apart from the phase (see `BaselineStatuses.failed`). */
  failed: boolean;
  baselineEmpty: boolean;
}

interface Flight {
  readonly b: PatternBaseline;
  readonly batch: readonly string[];
  readonly controller: AbortController;
  /** Templates freed since the send: their answers are dropped. */
  readonly dropped: Set<string>;
}

const isAbort = (e: unknown): boolean =>
  (e instanceof DOMException || e instanceof Error) && e.name === 'AbortError';

export class LoadedPatterns {
  readonly index: PatternIndex;
  private readonly pager: LogPager;
  private readonly now: () => number;
  private readonly entries = new Map<PatternBaseline, Entry>();
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribe: () => void;
  private shown: { readonly api: Pick<Api, 'queryPatterns'>; readonly b: PatternBaseline } | null =
    null;
  private flight: Flight | null = null;
  private gap: ReturnType<typeof setTimeout> | null = null;
  private lastSentAt = -Infinity;
  private disposed = false;
  private v = 0;

  constructor(pager: LogPager, opts: { max?: number; now?: () => number } = {}) {
    this.pager = pager;
    this.index = new PatternIndex(opts.max);
    this.now = opts.now ?? (() => performance.now());
    // Evicted pages are dropped at once, also while Lines is shown (≤ 4 bytes per held row).
    this.unsubscribe = pager.subscribe(() => {
      const before = this.index.version;
      this.index.prune(pager.buffer);
      const freed = this.drain();
      if (freed || this.index.version !== before) this.changed();
    });
  }

  /** +1 on every change of the statuses, or of the index by a prune. */
  get version(): number {
    return this.v;
  }

  /** The baseline's statuses; with an empty baseline every live template is `seen`. */
  statuses(b: PatternBaseline): BaselineStatuses {
    const e = this.entries.get(b);
    const map = e?.statuses ?? new Map<string, PatternStatus>();
    let pending = 0;
    let unverified = 0;
    for (const p of this.index.patterns()) {
      const s = map.get(p.template);
      if (s === undefined) {
        if (e?.baselineEmpty === true) map.set(p.template, 'seen');
        else pending += 1;
      } else if (s === 'unverified') unverified += 1;
    }
    return {
      statuses: map,
      phase: e?.phase ?? 'idle',
      baselineEmpty: e?.baselineEmpty ?? false,
      failed: e?.failed ?? false,
      unverified,
      pending,
    };
  }

  /** Patterns shows baseline `b`: its calls may be sent. */
  show(api: Pick<Api, 'queryPatterns'>, b: PatternBaseline): void {
    if (this.disposed) return;
    this.shown = { api, b };
    this.pump();
  }

  /** Patterns is no longer shown: no call is sent (one in flight still completes). */
  hide(): void {
    this.shown = null;
    this.clearGap();
  }

  /** Sends the shown baseline's next batch when §4.2 allows; else waits out the 2 s rule. */
  pump(): void {
    if (this.drain()) this.changed();
    this.clearGap();
    const shown = this.shown;
    if (this.disposed || shown === null) return;
    const e = this.entry(shown.b);
    if (e.phase === 'error' || e.baselineEmpty) return;
    if (!this.index.complete || this.flight !== null) return;
    const batch = this.batch(e);
    if (batch.length === 0) {
      // Nothing held is left unchecked (a failed batch's templates were evicted): every status
      // held came from an accepted answer, so the failure is settled without a request.
      if (e.failed) {
        e.failed = false;
        this.changed();
      }
      return;
    }
    const wait = this.lastSentAt + STATUS_GAP_MS - this.now();
    if (wait > 0) {
      this.gap = setTimeout(() => {
        this.gap = null;
        this.pump();
      }, wait);
      return;
    }
    this.send(shown.api, shown.b, batch);
  }

  /** The baseline's batch is sent again under the 2 s rule; it stays `failed` (no badges) until an
   *  answer is accepted. */
  retry(b: PatternBaseline): void {
    if (this.disposed) return;
    const e = this.entry(b);
    if (e.phase !== 'error') return;
    e.phase = 'idle';
    this.changed();
    this.pump();
  }

  subscribe = (listener: () => void): (() => void) => {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Aborts the call in flight, clears the timer, leaves the pager; later answers change nothing. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearGap();
    this.flight?.controller.abort();
    this.listeners.clear();
    this.unsubscribe();
  }

  private entry(b: PatternBaseline): Entry {
    let e = this.entries.get(b);
    if (e === undefined) {
      e = { statuses: new Map(), phase: 'idle', failed: false, baselineEmpty: false };
      this.entries.set(b, e);
    }
    return e;
  }

  /** The first `STATUS_BATCH` templates without a status, in Care order (no status: by total). */
  private batch(e: Entry): string[] {
    const todo = this.index.patterns().filter((p) => !e.statuses.has(p.template));
    return sortPatterns(todo, 'care')
      .slice(0, STATUS_BATCH)
      .map((p) => p.template);
  }

  private send(api: Pick<Api, 'queryPatterns'>, b: PatternBaseline, batch: string[]): void {
    const controller = new AbortController();
    const flight: Flight = { b, batch, controller, dropped: new Set() };
    this.flight = flight;
    this.lastSentAt = this.now();
    this.entry(b).phase = 'checking';
    this.changed();
    const req = patternsRequest(this.pager.input, b, batch);
    withTimeout(controller.signal, (s) => api.queryPatterns(this.pager.input.tenant, req, s)).then(
      (r) => {
        this.answered(flight, r);
      },
      (error: unknown) => {
        // An abort (dispose) changes nothing.
        if (isAbort(error) || this.disposed || this.flight !== flight) return;
        this.flight = null;
        const e = this.entry(b);
        e.phase = 'error';
        e.failed = true;
        this.changed();
        this.pump();
      },
    );
  }

  private answered(flight: Flight, r: PatternsResult): void {
    if (this.disposed || this.flight !== flight) return;
    this.flight = null;
    const e = this.entry(flight.b);
    if (r.kind !== 'statuses' || r.statuses.length !== flight.batch.length) {
      e.phase = 'error';
      e.failed = true;
    } else {
      e.phase = 'idle';
      e.failed = false;
      if (r.baselineEmpty) e.baselineEmpty = true;
      flight.batch.forEach((template, i) => {
        if (flight.dropped.has(template)) return;
        e.statuses.set(template, e.baselineEmpty ? 'seen' : (r.statuses[i] ?? 'unverified'));
      });
    }
    this.changed();
    this.pump();
  }

  /** Drops the statuses of the templates whose slot was freed; true when there were any. */
  private drain(): boolean {
    const freed = this.index.takeFreed();
    if (freed.length === 0) return false;
    for (const template of freed) {
      for (const e of this.entries.values()) e.statuses.delete(template);
      this.flight?.dropped.add(template);
    }
    return true;
  }

  private clearGap(): void {
    if (this.gap !== null) clearTimeout(this.gap);
    this.gap = null;
  }

  private changed(): void {
    if (this.disposed) return;
    this.v += 1;
    for (const l of [...this.listeners]) l();
  }
}

export interface LoadedView {
  readonly rows: readonly ListRow[];
  readonly status: BaselineStatuses;
  /** The index has not reached every held row. */
  readonly scanning: boolean;
  readonly lines: number;
  readonly other: number;
  /** Changes with every published step and every status change. */
  readonly version: number;
}

const NO_SUBSCRIBE = (): (() => void) => () => undefined;
const EMPTY: LoadedView = Object.freeze({
  rows: Object.freeze([]),
  status: Object.freeze({
    statuses: new Map<string, PatternStatus>(),
    phase: 'idle' as const,
    baselineEmpty: false,
    failed: false,
    unverified: 0,
    pending: 0,
  }),
  scanning: false,
  lines: 0,
  other: 0,
  version: 0,
});

/**
 * The loaded source of `pager` for baseline `b` (T26-044): the pager's `LoadedPatterns` (made on
 * the first call), shown while mounted, its index stepped as dedupe's is (T26-022: in the layout
 * effect, then `setTimeout` tasks of at most `SLICE_MS` and `STEP_ROWS` rows, publishing at most
 * every `PUBLISH_MS`, the first slice and the end at once) on every pager change, and pumped after
 * each slice.
 */
export function useLoadedPatterns(
  pager: LogPager,
  b: PatternBaseline,
  api: Pick<Api, 'queryPatterns'>,
): LoadedView {
  const lp = pager.patterns.loaded(() => new LoadedPatterns(pager));
  const state = useSyncExternalStore(pager.subscribe, pager.getState);
  const lpVersion = useSyncExternalStore(lp?.subscribe ?? NO_SUBSCRIBE, () => lp?.version ?? 0);
  const [published, setPublished] = useState(-1);

  useEffect(() => {
    if (lp === null) return undefined;
    lp.show(api, b);
    return () => {
      lp.hide();
    };
  }, [lp, api, b]);

  useLayoutEffect(() => {
    if (lp === null) return undefined;
    const window = { fromMs: pager.input.fromMs, toMs: pager.input.toMs };
    let timer: ReturnType<typeof setTimeout> | null = null;
    let last = -Infinity;
    const run = (): void => {
      timer = null;
      const now = performance.now();
      const until = now + SLICE_MS;
      let done = lp.index.step(pager.buffer, window, STEP_ROWS);
      while (!done && performance.now() < until) {
        done = lp.index.step(pager.buffer, window, STEP_ROWS);
      }
      lp.pump();
      if (!done && now - last < PUBLISH_MS) {
        timer = setTimeout(run, 0);
        return;
      }
      last = now;
      setPublished(lp.index.version);
      if (!done) timer = setTimeout(run, 0);
    };
    run();
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [lp, pager, state]);

  return useMemo((): LoadedView => {
    if (lp === null) return EMPTY;
    const status = lp.statuses(b);
    const rows = lp.index.patterns().map((p): ListRow => {
      const s = status.statuses.get(p.template);
      const row = { template: p.template, total: p.total, bins: p.bins };
      return s === undefined ? row : { ...row, status: s };
    });
    return {
      rows,
      status,
      scanning: !lp.index.complete,
      lines: lp.index.lines,
      other: lp.index.other,
      version: lp.index.version,
    };
    // `published` and `lpVersion` are the index's and the statuses' changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lp, b, published, lpVersion]);
}

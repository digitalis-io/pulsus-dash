/**
 * A pager's log patterns (T26-041; #376 §3.4, §4.2): the answer of the patterns route per
 * baseline, kept with the pager (`LogPager.patterns`), so leaving Patterns, another baseline, or a
 * remount of the stream (full screen) sends nothing again. At most one call per baseline, so at
 * most three per pager; each is bounded by `withTimeout` and aborted by `dispose()` (the pager's),
 * after which every answer is ignored. Every change bumps `version` and calls the listeners. It
 * also keeps the pager's loaded source (`loaded`, #377: made by the lazy `PatternList` chunk the
 * first time Patterns shows a `pipeline` answer) and disposes it with itself. Main thread; no
 * decode and no rendering here.
 */
import { useSyncExternalStore } from 'react';
import type { Api } from '../api/Api';
import type { PatternBaseline, PatternsRequest, PatternsResult } from '../api/types';
import type { Completeness } from '../data/decode';
import { withTimeout } from '../data/requestTimeout';
import { t } from '../i18n/t';
import type { LogPager, LogPagerInput } from './logPager';

export type PatternsState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'loading' }
  | { readonly phase: 'ready'; readonly result: PatternsResult }
  | { readonly phase: 'error'; readonly error: unknown };

const IDLE: PatternsState = Object.freeze({ phase: 'idle' });
const LOADING: PatternsState = Object.freeze({ phase: 'loading' });
const COUNT = new Intl.NumberFormat('en-GB');

const isAbort = (e: unknown): boolean =>
  (e instanceof DOMException || e instanceof Error) && e.name === 'AbortError';

export class PatternCache {
  private readonly input: LogPagerInput;
  private readonly entries = new Map<PatternBaseline, PatternsState>();
  private readonly flights = new Map<PatternBaseline, AbortController>();
  private readonly listeners = new Set<() => void>();
  private loadedSource: { dispose(): void } | null = null;
  private disposed = false;
  private v = 0;

  constructor(input: LogPagerInput) {
    this.input = input;
  }

  /**
   * The pager's loaded source (#377): made by `make` on the first call and kept until `dispose()`,
   * which disposes it; null once disposed.
   */
  loaded<T extends { dispose(): void }>(make: () => T): T | null {
    if (this.disposed) return null;
    if (this.loadedSource === null) this.loadedSource = make();
    // The one object `make` returned: every caller passes the same kind.
    return this.loadedSource as T;
  }

  /** The loaded source if it was made, else null. */
  peekLoaded(): { dispose(): void } | null {
    return this.loadedSource;
  }

  /** +1 on every change. */
  get version(): number {
    return this.v;
  }

  /** The baseline's state; `idle` when nothing was asked. */
  entry(b: PatternBaseline): PatternsState {
    return this.entries.get(b) ?? IDLE;
  }

  /** Asks for the baseline's patterns unless it has an entry (T26-041: one call per baseline). */
  ensure(api: Pick<Api, 'queryPatterns'>, b: PatternBaseline): void {
    if (this.disposed || this.entries.has(b)) return;
    this.send(api, b);
  }

  /** Drops the baseline's entry and asks again (the list's Retry). */
  retry(api: Pick<Api, 'queryPatterns'>, b: PatternBaseline): void {
    if (this.disposed) return;
    this.flights.get(b)?.abort();
    this.flights.delete(b);
    this.entries.delete(b);
    this.send(api, b);
  }

  subscribe = (listener: () => void): (() => void) => {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Aborts every call in flight and disposes the loaded source; later answers change nothing;
   *  listeners are dropped. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    this.loadedSource?.dispose();
    for (const c of this.flights.values()) c.abort();
    this.flights.clear();
  }

  private send(api: Pick<Api, 'queryPatterns'>, b: PatternBaseline): void {
    const controller = new AbortController();
    const i = this.input;
    const req = patternsRequest(i, b);
    this.flights.set(b, controller);
    this.entries.set(b, LOADING);
    this.changed();
    // Bounded (`withTimeout`): a stalled call settles as a `timeout` error, shown with Retry.
    withTimeout(controller.signal, (s) => api.queryPatterns(i.tenant, req, s)).then(
      (result) => {
        this.settle(b, controller, { phase: 'ready', result });
      },
      (error: unknown) => {
        // An abort (dispose, Retry) is not an error: its entry is gone or replaced.
        if (isAbort(error)) return;
        this.settle(b, controller, { phase: 'error', error });
      },
    );
  }

  private settle(b: PatternBaseline, controller: AbortController, s: PatternsState): void {
    if (this.disposed || this.flights.get(b) !== controller) return;
    this.flights.delete(b);
    this.entries.set(b, s);
    this.changed();
  }

  private changed(): void {
    this.v += 1;
    for (const l of [...this.listeners]) l();
  }
}

/**
 * The patterns body of a pager's input (T26-041): its query, window, timeout, variables and filters
 * (none of the empty ones) and the baseline; with `templates`, the loaded source's statuses (#377).
 */
export function patternsRequest(
  i: LogPagerInput,
  b: PatternBaseline,
  templates?: readonly string[],
): PatternsRequest {
  return {
    query: i.query,
    fromMs: i.fromMs,
    toMs: i.toMs,
    baseline: b,
    ...(templates === undefined ? {} : { templates }),
    ...(i.timeoutMs === undefined ? {} : { timeoutMs: i.timeoutMs }),
    // No variables, no member (a board panel's pager holds `{}`).
    ...(i.vars === undefined || Object.keys(i.vars).length === 0 ? {} : { vars: i.vars }),
    ...(i.filters === undefined || i.filters.length === 0 ? {} : { filters: i.filters }),
  };
}

const NO_SUBSCRIBE = (): (() => void) => () => undefined;

/** `pager.patterns.entry(b)`, re-rendering on every change; `idle` without a pager. */
export function usePatternEntry(pager: LogPager | null, b: PatternBaseline): PatternsState {
  const cache = pager?.patterns ?? null;
  return useSyncExternalStore(cache === null ? NO_SUBSCRIBE : cache.subscribe, () =>
    cache === null ? IDLE : cache.entry(b),
  );
}

/**
 * What the notice and the badge show while Patterns is shown (T26-049, PRF-031): a server-source
 * answer's completeness (its `truncated` includes the 1 000 cap, its warnings "NEW not verified"),
 * with the approximation's note when the diff ran; null while loading, after an error and for the
 * loaded source (no notice or badge).
 */
export function patternsCompleteness(s: PatternsState): Completeness | null {
  if (s.phase !== 'ready' || s.result.kind !== 'patterns') return null;
  const r = s.result;
  if (r.approximation === null) return r.completeness;
  const n = COUNT.format(r.coverage?.unverified ?? 0);
  return { ...r.completeness, infos: [...r.completeness.infos, t('logs.patterns.approx', { n })] };
}

/**
 * One fetch per identical board request in flight (the refresh churn): panels that send the same
 * request (the same tenant, scope, text, variables, window, step, width and rank, or the same
 * instant) at the same time share one fetch, keyed by the full request and the refresh epoch. A
 * caller's abort rejects its own promise only; the fetch is aborted when every caller has gone. The
 * fetch asks again when it is refused (`whenFree`, #813) while a waiting caller is on screen: once
 * for all of them.
 * Only requests in flight are shared: a settled answer is never kept, so a Retry, the editor's Run
 * again or a scope change always reaches the server. Store-backed runs are shared by the range
 * store and do not come here.
 */

interface Entry {
  readonly promise: Promise<unknown>;
  readonly ctrl: AbortController;
  /** The callers still waiting: whether each is on screen, and what it does on a wait. */
  readonly waiting: Set<{
    readonly shown: () => boolean;
    readonly onWait?: ((on: boolean) => void) | undefined;
  }>;
  /** The fetch was refused and waits to be sent again. */
  waits: boolean;
}

export interface RequestShare {
  /**
   * `start(signal, shown)` once per `key` in flight; each caller's `signal` cancels its own wait.
   * `start`'s `shown`: one of the callers still waiting is on screen (their own `shown`); its
   * `waits`: the fetch waits to be sent again, or no longer, which each caller hears (`onWait`).
   */
  run<T>(
    key: string,
    signal: AbortSignal,
    start: (signal: AbortSignal, shown: () => boolean, waits: (on: boolean) => void) => Promise<T>,
    shown?: () => boolean,
    onWait?: (on: boolean) => void,
  ): Promise<T>;
  /** Requests in flight. */
  size(): number;
}

const abortError = (): DOMException => new DOMException('cancelled', 'AbortError');

export function createRequestShare(): RequestShare {
  const live = new Map<string, Entry>();
  return {
    run<T>(
      key: string,
      signal: AbortSignal,
      start: (s: AbortSignal, shown: () => boolean, waits: (on: boolean) => void) => Promise<T>,
      shown: () => boolean = () => true,
      onWait?: (on: boolean) => void,
    ): Promise<T> {
      if (signal.aborted) return Promise.reject(abortError());
      let found = live.get(key);
      if (found === undefined) {
        const ctrl = new AbortController();
        const waiting: Entry['waiting'] = new Set();
        const promise: Promise<unknown> = start(
          ctrl.signal,
          () => [...waiting].some((c) => c.shown()),
          (on) => {
            const e = live.get(key);
            if (e?.ctrl !== ctrl || e.waits === on) return;
            e.waits = on;
            for (const c of [...waiting]) c.onWait?.(on);
          },
        );
        const created: Entry = { promise, ctrl, waiting, waits: false };
        const forget = (): void => {
          if (live.get(key) === created) live.delete(key);
        };
        void promise.then(forget, forget);
        live.set(key, created);
        found = created;
      }
      const entry = found;
      const caller = { shown, onWait };
      entry.waiting.add(caller);
      if (entry.waits) onWait?.(true);
      let left = false;
      let onAbort = (): void => undefined;
      const leave = (): void => {
        if (left) return;
        left = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiting.delete(caller);
      };
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = (): void => {
          if (left) return;
          leave();
          reject(abortError());
          if (entry.waiting.size > 0) return;
          // The last caller has gone: the fetch goes, and a later caller starts a new one.
          if (live.get(key) === entry) live.delete(key);
          entry.ctrl.abort();
        };
      });
      signal.addEventListener('abort', onAbort, { once: true });
      return Promise.race([entry.promise as Promise<T>, aborted]).finally(leave);
    },
    size: () => live.size,
  };
}

const shares = new WeakMap<object, RequestShare>();

/** The share of one page's API (one per `Api` object: each test's API has its own). */
export function requestShareOf(api: object): RequestShare {
  let s = shares.get(api);
  if (s === undefined) {
    s = createRequestShare();
    shares.set(api, s);
  }
  return s;
}

/**
 * The one retry of a query that was refused because the tenant's queries are at their limit (429
 * `busy`; #812, #813): the range store's runs and the single requests of panels and Explore use it.
 * At most three more tries, one at a time, only while what they serve is on screen.
 *
 * The least waits before each: the server's `Retry-After` counts when it is longer, up to
 * `BUSY_MAX_MS`, and up to a fifth is added so that panels don't come back together. The caller
 * waits inside the place its request had (a scheduler slot, a shared fetch, a page in flight), so
 * there are never more requests at a time; after the last try the refusal is the error.
 */
import { isApiError, type ApiError } from '../api/types';

export const BUSY_WAITS_MS: readonly number[] = [500, 1_000, 2_000];
export const BUSY_MAX_MS = 5_000;
/** How often a wait looks whether what it serves is still on screen. */
export const SCREEN_MS = 100;

/** The store's injected clock and chance (its tests); default the page's. */
export interface WhenFreeDeps {
  readonly random?: () => number;
  readonly timers?: {
    set(cb: () => void, ms: number): unknown;
    clear(h: unknown): void;
  };
  /** Called at each refusal that may be followed by a wait, before `onScreen` is read. */
  readonly onRefused?: (e: ApiError) => void;
}

const abortError = (): DOMException => new DOMException('cancelled', 'AbortError');

const PAGE_TIMERS = {
  set: (cb: () => void, ms: number): unknown => setTimeout(cb, ms),
  clear: (h: unknown): void => {
    clearTimeout(h as ReturnType<typeof setTimeout>);
  },
};

/**
 * `send`, again after each of `BUSY_WAITS_MS` while it is refused and `onScreen()`, which is read
 * at the refusal, every `SCREEN_MS` of the wait and at its end: once it is false the wait ends with
 * the refusal, and the place is free. `signal` ends the wait with an `AbortError`; each try is
 * bounded by `send` itself, so the waits don't count towards a request's timeout.
 */
export async function whenFree<T>(
  signal: AbortSignal,
  onScreen: () => boolean,
  send: () => Promise<T>,
  d: WhenFreeDeps = {},
): Promise<T> {
  const timers = d.timers ?? PAGE_TIMERS;
  const random = d.random ?? Math.random;
  for (const least of BUSY_WAITS_MS) {
    let refusal: ApiError;
    try {
      return await send();
    } catch (e) {
      if (signal.aborted || !isApiError(e, 'busy')) throw e;
      d.onRefused?.(e);
      if (!onScreen()) throw e;
      refusal = e;
    }
    const asked = Number(refusal.detail.hint?.['retryAfter'] ?? 0) * 1_000;
    const ms = Math.max(least, Math.min(BUSY_MAX_MS, Number.isFinite(asked) ? asked : 0));
    await new Promise<void>((resolve, reject) => {
      const stop = (): void => {
        timers.clear(end);
        timers.clear(look);
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        stop();
        reject(abortError());
      };
      // The look has its own timer: a hidden tab slows a chain of timers down, not the wait's end.
      const watch = (): unknown =>
        timers.set(() => {
          if (onScreen()) {
            look = watch();
            return;
          }
          stop();
          reject(refusal);
        }, SCREEN_MS);
      const end = timers.set(
        () => {
          stop();
          if (onScreen()) resolve();
          else reject(refusal);
        },
        ms * (1 + 0.2 * random()),
      );
      let look = watch();
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  return send();
}

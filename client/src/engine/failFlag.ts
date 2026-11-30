/**
 * The page's engine failure flag (plan #68 C1 §4.3, T03-025): after a fatal engine failure, or a
 * boot that failed (`markOnFailure`, plan #256 §3.2), this page and later pages of the session
 * start on Canvas 2D. The flag lives in module memory for the
 * page and in `sessionStorage` for the session; storage that throws (blocked, or in a sandbox) is
 * ignored. Limitation: without storage a reload tries the engine again.
 */
const KEY = 'pulsus-dash.engine-failed';
/** Why (the failure's message), beside the flag: `data-engine-reason` and the boot log read it. */
const REASON_KEY = 'pulsus-dash.engine-failed-reason';

let failed = false;
let failedReason: string | null = null;

export function sessionFailed(): boolean {
  if (failed) return true;
  try {
    return sessionStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

export function markSessionFailed(reason?: string): void {
  failed = true;
  if (reason !== undefined) failedReason = reason;
  try {
    sessionStorage.setItem(KEY, '1');
    if (reason !== undefined) sessionStorage.setItem(REASON_KEY, reason);
  } catch {
    // The memory flag still holds for this page.
  }
}

/** Why the session is marked, when it is and the reason was kept; null otherwise. */
export function sessionFailedReason(): string | null {
  if (!sessionFailed()) return null;
  if (failedReason !== null) return failedReason;
  try {
    return sessionStorage.getItem(REASON_KEY);
  } catch {
    return null;
  }
}

/**
 * `load`, but a rejection marks the session failed (T03 §9.2) before it is rethrown. The one
 * exception is a build without the engine (`error.name === 'EngineAbsent'`): building the engine
 * must take effect at the next reload.
 */
export function markOnFailure<A extends unknown[], T>(
  load: (...a: A) => Promise<T>,
  mark: (reason: string) => void = markSessionFailed,
): (...a: A) => Promise<T> {
  return (...a: A) =>
    load(...a).catch((e: unknown) => {
      // A build without the engine, or an atlas made from another font (a build defect, #69
      // Part 1): the next build takes effect at the next reload.
      if (!(e instanceof Error && (e.name === 'EngineAbsent' || e.name === 'AtlasStale'))) {
        mark(e instanceof Error ? e.message : String(e));
      }
      throw e;
    });
}

/** Tests only: clears the page and session flag. */
export function clearSessionFailed(): void {
  failed = false;
  failedReason = null;
  try {
    sessionStorage.removeItem(KEY);
    sessionStorage.removeItem(REASON_KEY);
  } catch {
    // Nothing to clear.
  }
}

/** Stub (tests first). */
export type BootPolicy =
  | { readonly kind: 'boot' }
  | { readonly kind: 'retry'; readonly failures: number; readonly reason: string }
  | { readonly kind: 'off'; readonly failures: number; readonly reason: string };

export function bootPolicy(): BootPolicy {
  return sessionFailed() ? { kind: 'off', failures: 1, reason: 'earlier' } : { kind: 'boot' };
}

export function retryingReason(_p: BootPolicy): string {
  return '';
}

export function beginRetry(): void {
  // Stub.
}

export function retrySucceeded(): void {
  // Stub.
}

export function asRetry<T>(_p: BootPolicy, load: () => Promise<T>): () => Promise<T> {
  return load;
}

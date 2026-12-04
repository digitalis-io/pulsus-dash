/**
 * The page's engine failure flag (plan #68 C1 §4.3, T03-025) and its retry policy. A fatal engine
 * failure, or a boot that failed (`markOnFailure`, plan #256 §3.2), sets the flag: the count of
 * consecutive failures in the session, with the last failure's reason beside it. A past failure
 * never sticks (`bootPolicy`): the next page retries the engine in the background, drawing on
 * Canvas 2D meanwhile, and a retry that boots clears the flag. Only three failures in a row
 * (`AUTO_RETRY_LIMIT`) stop the automatic retry for the session; the banner's Retry GPU clears them.
 *
 * A retry counts itself before it boots (`beginRetry`), so a boot that traps the tab (it never
 * settles) is still counted: a crash loop stops after three loads. Each page counts at most once;
 * a trap later on a page whose retry booted continues that page's count.
 *
 * The flag lives in module memory for the page and in `sessionStorage` for the session; storage
 * that throws (blocked, or in a sandbox) is ignored. Limitation: without storage a reload tries
 * the engine again, uncounted.
 */
import { engineReason } from './reason';

const KEY = 'pulsus-dash.engine-failed';
/** Why (the failure's message), beside the flag: `data-engine-reason` and the boot log read it. */
const REASON_KEY = 'pulsus-dash.engine-failed-reason';

/** Consecutive failures after which the session stops retrying the engine on its own. */
export const AUTO_RETRY_LIMIT = 3;

/** This page's count (0: none in memory). */
let count = 0;
let failedReason: string | null = null;
/** The failures before this page's own; set once the page counted (a retry or a mark). */
let before: number | null = null;

/** The stored count: absent 0; a value that is not a positive count (an older flag) is 1. */
function stored(): number {
  try {
    const v = sessionStorage.getItem(KEY);
    if (v === null) return 0;
    const n = Number.parseInt(v, 10);
    return Number.isFinite(n) && n > 0 ? n : 1;
  } catch {
    return 0;
  }
}

function store(n: number, reason?: string): void {
  count = n;
  try {
    sessionStorage.setItem(KEY, String(n));
    // #611: only a category is stored (`engineReason`).
    if (reason !== undefined) sessionStorage.setItem(REASON_KEY, engineReason(reason));
  } catch {
    // The memory flag still holds for this page.
  }
}

function removeStored(): void {
  try {
    sessionStorage.removeItem(KEY);
    sessionStorage.removeItem(REASON_KEY);
  } catch {
    // Nothing to clear.
  }
}

/** Consecutive engine failures in this session (0: none). */
export function failureCount(): number {
  return Math.max(count, stored());
}

export function sessionFailed(): boolean {
  return failureCount() > 0;
}

/** Marks the session failed; the page's first mark (or its retry) adds one to the count. */
export function markSessionFailed(reason?: string): void {
  before ??= failureCount();
  if (reason !== undefined) failedReason = engineReason(reason);
  store(before + 1, reason);
}

/** Why the session is marked, when it is and the reason was kept; null otherwise. */
export function sessionFailedReason(): string | null {
  if (!sessionFailed()) return null;
  if (failedReason !== null) return failedReason;
  try {
    const raw = sessionStorage.getItem(REASON_KEY);
    if (raw === null) return null;
    // #611: a reason an older build stored (its error's text) is replaced on read; the count
    // stays.
    const safe = engineReason(raw);
    if (safe !== raw) sessionStorage.setItem(REASON_KEY, safe);
    return safe;
  } catch {
    return null;
  }
}

/**
 * What this page does with the engine: `boot` (no failure), `retry` (boot it in the background,
 * Canvas 2D meanwhile) or `off` (`AUTO_RETRY_LIMIT` failures in a row: Canvas 2D, no request).
 */
export type BootPolicy =
  | { readonly kind: 'boot' }
  | { readonly kind: 'retry'; readonly failures: number; readonly reason: string }
  | { readonly kind: 'off'; readonly failures: number; readonly reason: string };

export function bootPolicy(): BootPolicy {
  const failures = failureCount();
  if (failures === 0) return { kind: 'boot' };
  const reason = sessionFailedReason() ?? 'earlier';
  return failures >= AUTO_RETRY_LIMIT
    ? { kind: 'off', failures, reason }
    : { kind: 'retry', failures, reason };
}

/** `data-engine-reason` and the boot log while a retry runs: `retrying:<count>:<reason>`. */
export function retryingReason(p: BootPolicy & { kind: 'retry' }): string {
  return `retrying:${String(p.failures)}:${engineReason(p.reason)}`;
}

/** A retry starts: it is counted now, so a boot that never settles still counts. */
export function beginRetry(): void {
  before ??= failureCount();
  store(before + 1);
}

/** The retry booted: the flag is cleared (the page's count stays, for a later trap). */
export function retrySucceeded(): void {
  count = 0;
  failedReason = null;
  removeStored();
}

/**
 * `load` as the policy runs it: for `retry`, counted before it starts (`beginRetry`) and cleared
 * when it boots (`retrySucceeded`), before the caller sees the backend. Otherwise `load` itself.
 */
export function asRetry<T>(p: BootPolicy, load: () => Promise<T>): () => Promise<T> {
  if (p.kind !== 'retry') return load;
  return () => {
    beginRetry();
    return load().then((b) => {
      retrySucceeded();
      return b;
    });
  };
}

/**
 * Whether a boot rejection is an engine failure: not a build without the engine (`EngineAbsent`)
 * and not an atlas made from another font (`AtlasStale`, a build defect, #69 Part 1); the next
 * build takes effect at the next reload.
 */
export function countsAsFailure(e: unknown): boolean {
  return !(e instanceof Error && (e.name === 'EngineAbsent' || e.name === 'AtlasStale'));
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
      if (countsAsFailure(e)) mark(e instanceof Error ? e.message : String(e));
      throw e;
    });
}

/** Clears the page and session flag and the count (the banner's Retry GPU; tests). */
export function clearSessionFailed(): void {
  count = 0;
  failedReason = null;
  before = null;
  removeStored();
}

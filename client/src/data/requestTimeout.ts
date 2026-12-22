/**
 * The client's bound on one board data or variable request (refresh churn): a request that has not
 * settled after `requestTimeout.ms` (60 s: twice the BFF's default `timeout_ms` of 30 s, so a query
 * the server times out reports its own error first) is aborted and rejects with an `ApiError`
 * `timeout`, which the panel shows as its error; the next refresh runs it again. It bounds a stall
 * (a connection that never answers), so a panel never waits for good. Dev builds count the timeouts
 * on `<html>` (`data-request-timeouts`).
 */
import { ApiError } from '../api/types';

/** The client's own limit, not the server's: the connection stalled, whatever the query costs. */
export class StalledRequest extends ApiError {
  constructor(ms: number) {
    super('timeout', `the request did not settle in ${String(ms)} ms`);
  }
}

/** Mutable for the tests. */
export const requestTimeout = { ms: 60_000 };

let timeouts = 0;

function noteTimeout(): void {
  if (!import.meta.env.DEV || typeof document === 'undefined') return;
  timeouts += 1;
  document.documentElement.dataset['requestTimeouts'] = String(timeouts);
  console.info(`pulsus refresh: a request timed out after ${String(requestTimeout.ms)} ms`);
}

/**
 * `run` under a signal that `signal` aborts and that the timeout aborts; settles at the timeout at
 * the latest, with an `ApiError` `timeout`, whether or not `run` honours its signal.
 */
export function withTimeout<T>(
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
  ms: number = requestTimeout.ms,
): Promise<T> {
  const ctrl = new AbortController();
  const onAbort = (): void => {
    ctrl.abort(signal?.reason);
  };
  if (signal?.aborted === true) ctrl.abort(signal.reason);
  else signal?.addEventListener('abort', onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      noteTimeout();
      reject(new StalledRequest(ms));
      ctrl.abort();
    }, ms);
  });
  return Promise.race([run(ctrl.signal), timedOut]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  });
}

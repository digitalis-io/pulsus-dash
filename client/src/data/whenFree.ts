export const BUSY_WAITS_MS: readonly number[] = [500, 1_000, 2_000];
export const BUSY_MAX_MS = 5_000;

export function whenFree<T>(
  _signal: AbortSignal,
  _onScreen: () => boolean,
  send: () => Promise<T>,
): Promise<T> {
  return send();
}

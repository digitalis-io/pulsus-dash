/** Stub (tests first, #199). */
export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

export interface WallClock {
  now(): number;
  subscribe(cb: () => void, due: (now: number) => number): () => void;
}

export function createWallClock(
  nowFn: () => number = Date.now,
  _timers?: Timers,
  _doc?: Pick<Document, 'hidden' | 'addEventListener'>,
): WallClock {
  return { now: nowFn, subscribe: () => () => undefined };
}

export const boundaryDue =
  (_unitMs: number) =>
  (now: number): number =>
    now;

export function countdownDue(_toMs: number): (now: number) => number {
  return (now) => now;
}

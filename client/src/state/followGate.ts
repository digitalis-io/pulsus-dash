/**
 * The board's follow gate (ADR-0048): a stub, so the tests compile. Every chart goes at once.
 */
import { createContext } from 'react';

export const FOLLOW_GATE_MS = 2_500;

export interface FollowGateTimers {
  readonly setTimer: (fn: () => void, ms: number) => number;
  readonly clearTimer: (id: number) => void;
}

export type FollowGateKey = object;

export class FollowGate {
  constructor(readonly timers?: FollowGateTimers) {}

  hold(_key: FollowGateKey): void {}

  ready(_key: FollowGateKey, go: () => void): void {
    go();
  }

  waiting(_key: FollowGateKey): boolean {
    return false;
  }

  leave(_key: FollowGateKey): void {}
}

export const FollowGateContext = createContext<FollowGate | null>(null);

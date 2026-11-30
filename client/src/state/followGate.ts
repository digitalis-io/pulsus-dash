/**
 * The board's follow gate (ADR-0048): the charts of a board glide together on a refresh.
 *
 * A refresh's answers come in one by one, and each commits a render of its panel. A chart that
 * glided as soon as its own answer was in would glide while the other panels' answers are being
 * rendered: on a board of real panels those renders take the main thread for most of its 350 ms,
 * so the glide shows as one or two frames. Through the gate, a chart whose answer is in waits while
 * another chart of the board still loads its follow's answer. When the last one is in, every
 * waiting chart is let go in the same task, so all glides start in one animation frame, after the
 * renders.
 *
 * A round starts with the first chart that holds a follow's answer back while it loads (`hold`) and
 * ends when none loads. It waits at most `FOLLOW_GATE_MS` from its start (within the controller's
 * `FOLLOW_HOLD_MS`); after that, each answer goes as it comes. A chart with no load in flight is
 * never waited for. The caller's timer.
 */
import { createContext } from 'react';

/** The longest a round holds its answers back, from its first load (the controller holds 3 s). */
export const FOLLOW_GATE_MS = 2_500;

export interface FollowGateTimers {
  readonly setTimer: (fn: () => void, ms: number) => number;
  readonly clearTimer: (id: number) => void;
}

const WINDOW_TIMERS: FollowGateTimers = {
  setTimer: (fn, ms) => window.setTimeout(fn, ms),
  clearTimer: (id) => {
    window.clearTimeout(id);
  },
};

/** A chart's place in the gate: one per chart frame. */
export type FollowGateKey = object;

export class FollowGate {
  /** Charts holding a follow's answer back while it loads. */
  private readonly loading = new Set<FollowGateKey>();
  /** Charts whose answer is in, waiting for the others: let go by calling the function. */
  private readonly parked = new Map<FollowGateKey, () => void>();
  /** The round's deadline; null between rounds. */
  private timer: number | null = null;
  /** The round's deadline passed: answers go as they come until the round ends. */
  private expired = false;

  constructor(private readonly timers: FollowGateTimers = WINDOW_TIMERS) {}

  /** `key` holds its follow's answer back while it loads. */
  hold(key: FollowGateKey): void {
    this.parked.delete(key);
    this.loading.add(key);
    if (this.timer !== null || this.expired) return;
    this.timer = this.timers.setTimer(() => {
      this.timer = null;
      this.expired = true;
      this.release();
    }, FOLLOW_GATE_MS);
  }

  /**
   * `key`'s answer is in: `go` runs now when no other chart still loads (or the round's time is up),
   * else when the last one is in.
   */
  ready(key: FollowGateKey, go: () => void): void {
    this.loading.delete(key);
    this.parked.delete(key);
    if (this.loading.size > 0 && !this.expired) {
      this.parked.set(key, go);
      return;
    }
    this.release();
    go();
    this.settle();
  }

  /** `key`'s answer is in and waits for the others. */
  waiting(key: FollowGateKey): boolean {
    return this.parked.has(key);
  }

  /** `key` takes no part any more (a window change of another kind, an unmount). */
  leave(key: FollowGateKey): void {
    this.parked.delete(key);
    if (!this.loading.delete(key) || this.loading.size > 0) return;
    this.release();
    this.settle();
  }

  /** Lets every waiting chart go, in the order they waited. */
  private release(): void {
    const go = [...this.parked.values()];
    this.parked.clear();
    for (const g of go) g();
  }

  /** No chart loads: the round ends. */
  private settle(): void {
    if (this.loading.size > 0) return;
    if (this.timer !== null) this.timers.clearTimer(this.timer);
    this.timer = null;
    this.expired = false;
  }
}

/** The board's gate; null (Explore, a solo chart): each chart glides on its own answer. */
export const FollowGateContext = createContext<FollowGate | null>(null);

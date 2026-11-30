/**
 * The refresh follow's window in `ChartFrame` (ADR-0048, ADR-0055): which motion a window change
 * goes with, and the refresh that waits for its answer. A refresh (the window moved forward at the
 * same width under the same expressions, `windowMotion`) is not sent at once: it is held as a
 * `PendingRefresh` and goes to the frame with its answer, so the chart glides with the data however
 * late it comes (under reduced motion it cuts with it). Dev builds name on the frame's host why a
 * refresh did not glide (`data-follow-cut`).
 */
import type { ChartFrame as EngineFrame, TimeMotion, TimeWindow } from '../engine/api';
import { windowMotion, type ResolvedWindow } from '../state/followWindow';

/** `prefers-reduced-motion: reduce` (VL-016): a data transition becomes an instant cut. */
export function reducedMotion(): boolean {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * The longest a refresh's window waits for its answer while that answer still loads (ADR-0055):
 * past it the window goes alone and the late answer cuts in.
 */
export const REFRESH_LOAD_HOLD_MS = 15_000;

/**
 * How long a load that ended with no new answer settles before the refresh goes over the data
 * shown: Refresh now cancels a refetch and starts it again in the same task, and the run reports
 * the gap as a finished load.
 */
export const NO_ANSWER_SETTLE_MS = 100;

/**
 * A refresh decided but not sent yet (ADR-0055): its window goes to the frame with its answer, so
 * the chart glides (or, under reduced motion, cuts) with the data however late it comes. `motion`
 * null: nothing to send (a fixed range's refresh under reduced motion), only the data waits.
 * `since`: when the first refresh of the wait was decided (`performance.now()`).
 */
export interface PendingRefresh {
  readonly window: TimeWindow;
  readonly motion: 'follow' | 'cut' | null;
  readonly since: number;
}

/** Why a refresh did not glide with its answer (dev builds: `data-follow-cut` and a log line). */
export type FollowCut = 'reduced-motion' | 'hold-expired' | 'no-answer';

/** Dev builds only: names on the host why the last refresh did not glide (null: it glided). */
export function noteCut(host: HTMLElement | null, cut: FollowCut | null): void {
  if (!import.meta.env.DEV || host === null) return;
  if (cut === null) {
    delete host.dataset['followCut'];
    return;
  }
  host.dataset['followCut'] = cut;
  const engine = host.querySelector<HTMLElement>('canvas:not([data-retired])')?.dataset['engine'];
  console.info(
    `pulsus follow: ${host.dataset['frameId'] ?? ''} refresh cut (${cut}, ${engine ?? '-'})`,
  );
}

/**
 * Sends `w` to the frame unless it is the window sent last (an equal window would clear the hover):
 * a change other than a refresh as `morph`, under reduced motion as `cut`. A refresh is not sent:
 * it becomes `pending` and goes with its answer (ADR-0055); `refresh` is returned.
 */
export function sendWindow(
  frame: EngineFrame | null,
  sent: { current: ResolvedWindow | null },
  w: ResolvedWindow,
  pending: { current: PendingRefresh | null },
): TimeMotion | 'refresh' | null {
  const prev = sent.current;
  if (frame === null) return null;
  sent.current = w;
  if (prev !== null && prev.fromMs === w.fromMs && prev.toMs === w.toMs) return null;
  const win = { fromMs: w.fromMs, toMs: w.toMs };
  if (windowMotion(prev, w) === 'follow') {
    pending.current = {
      window: win,
      motion: reducedMotion() ? 'cut' : 'follow',
      since: pending.current?.since ?? performance.now(),
    };
    return 'refresh';
  }
  pending.current = null;
  const motion = reducedMotion() ? 'cut' : 'morph';
  frame.setTimeWindow(win, motion);
  return motion;
}

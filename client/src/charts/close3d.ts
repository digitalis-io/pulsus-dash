/**
 * The 3D workspace's close (owner decision 2026-12-01): the modal goes at once and its frame is
 * torn down afterwards, in idle time. One console line per step, so a slow close can be reported
 * from any machine: `pulsus 3d: close <reason>` as it is asked, then `pulsus 3d: close hidden in
 * <ms>` once the modal is gone and `pulsus 3d: close teardown in <ms>` once the frame is disposed,
 * both from the press.
 */

let asked: number | null = null;

/** A close was asked (`button`, `escape`, `dismiss`): the clock of the lines that follow starts. */
export function askClose3d(reason: string): void {
  asked = performance.now();
  console.info(`pulsus 3d: close ${reason}`);
}

/** A step of the close done: the modal `hidden`, or the frame's `teardown`. */
export function noteClose3d(step: 'hidden' | 'teardown'): void {
  if (asked === null) return;
  const ms = Math.round(performance.now() - asked);
  console.info(`pulsus 3d: close ${step} in ${String(ms)} ms`);
  if (step === 'teardown') asked = null;
}

/** The longest an idle callback waits, ms: the teardown runs by then even on a busy page. */
const IDLE_TIMEOUT_MS = 1000;

/** Runs `fn` when the page is idle (within `IDLE_TIMEOUT_MS`), else on the next task. */
export function whenIdle(fn: () => void): void {
  if (typeof globalThis.requestIdleCallback === 'function') {
    globalThis.requestIdleCallback(fn, { timeout: IDLE_TIMEOUT_MS });
  } else {
    setTimeout(fn, 0);
  }
}

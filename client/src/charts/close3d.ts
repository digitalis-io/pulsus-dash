/**
 * The 3D workspace's close (owner decision 2026-12-01): the modal goes at once and its frame is
 * torn down afterwards, in idle time. One console line per step, so a slow close can be reported
 * from any machine: `pulsus 3d: close <reason>` as it is asked, then `pulsus 3d: close hidden in
 * <ms> ms` once the modal's content is gone and `pulsus 3d: close teardown in <ms> ms` once the
 * frame is disposed, both from the press.
 */

let asked = -1;

const log = (s: string): void => {
  console.info(`pulsus 3d: close ${s}`);
};

/** A close was asked (`button`, or `dismiss`: Esc or the overlay): the clock starts. */
export function askClose3d(reason: string): void {
  asked = performance.now();
  log(reason);
}

/** A step of the close done: the modal's content `hidden`, or the frame's `teardown`. */
export function noteClose3d(step: 'hidden' | 'teardown'): void {
  if (asked < 0) return;
  log(`${step} in ${String(Math.round(performance.now() - asked))} ms`);
}

/** Runs `fn` when the page is idle (within 1 s), else on the next task. */
export function whenIdle(fn: () => void): void {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(fn, { timeout: 1000 });
  else setTimeout(fn);
}

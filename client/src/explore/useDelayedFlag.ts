/** True once `on` has been true for `delayMs` (the Explore shimmer, plan #63 Part C §4.1). */
import { useEffect, useState } from 'react';

export function useDelayedFlag(on: boolean, delayMs: number): boolean {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!on) return;
    const id = setTimeout(() => {
      setLate(true);
    }, delayMs);
    return () => {
      clearTimeout(id);
      // Each new `on` period starts not late. Reset as the period ends (#652), not while rendering
      // the next one: an update during render runs the caller's whole render again (a board panel's
      // run hooks, as its query starts).
      setLate(false);
    };
  }, [on, delayMs]);
  return on && late;
}

/**
 * What a page does once with what the navigation that opened it handed over (a create's "Saved",
 * the test it asked for, a prefill), when the user is there to stay (#774). While they are on their
 * way to another page it waits: rewriting the history entry would take them back. A navigation that
 * keeps them on the page (a time range change) cancels that leave, and `consume` then runs.
 */
import { useEffect, useRef } from 'react';
import { NavigationType, useLocation, useNavigationType } from 'react-router';
import { useIsLeaving } from './useLeaving';

/**
 * Runs `consume` once per mount. `fresh`: false when the page was reached by Back, Forward or a
 * reload, so what was handed over is about something the user did earlier.
 */
export function useArrival(consume: (fresh: boolean) => void): void {
  const location = useLocation();
  const isLeaving = useIsLeaving();
  const type = useNavigationType();
  const openedBy = useRef(type);
  const done = useRef(false);
  useEffect(() => {
    if (done.current || isLeaving(location.pathname)) return;
    done.current = true;
    // `type` now: someone who left and pressed Back before the other page showed never unmounted this one.
    consume(openedBy.current !== NavigationType.Pop && type !== NavigationType.Pop);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `consume` runs once, as of that render
  }, [location, isLeaving]);
}

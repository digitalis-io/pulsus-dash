/** For what lies over the page and goes as another page is chosen: the phone's menu, the boards beside the rail. */
import { useState } from 'react';
import { NavigationType, useLocation, useNavigationType } from 'react-router';

/** Calls `left`, a state's setter, in the render after a page was chosen, also the one that was open. */
export function useVisit(left: () => void): void {
  const { key, pathname } = useLocation();
  const type = useNavigationType();
  const [at, setAt] = useState({ key, pathname });
  if (at.key === key) return;
  setAt({ key, pathname });
  // A page that only replaces its own address (its time, its variables) changes nothing.
  if (at.pathname !== pathname || type !== NavigationType.Replace) left();
}

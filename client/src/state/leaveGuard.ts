import type { RefObject } from 'react';
import { useBlocker } from 'react-router';

export function useLeaveGuard(
  on: boolean,
  o: { readonly allowed?: RefObject<boolean>; readonly refuse?: () => void } = {},
): { readonly asked: boolean; readonly leave: () => void; readonly stay: () => void } {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      on && currentLocation.pathname !== nextLocation.pathname && o.allowed?.current !== true,
  );
  return {
    asked: blocker.state === 'blocked',
    leave: () => blocker.proceed?.(),
    stay: () => blocker.reset?.(),
  };
}

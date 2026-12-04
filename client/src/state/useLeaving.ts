/**
 * Whether the data router is on its way to another page (#528 review r7): a navigation is under
 * way (`useNavigation().state` is not `idle`) and its target's path is not this page's. A late
 * mutation answer or a debounced URL write must not override it.
 */
import { useLocation, useNavigation } from 'react-router';

export function useLeaving(): boolean {
  const navigation = useNavigation();
  const { pathname } = useLocation();
  return navigation.state !== 'idle' && navigation.location.pathname !== pathname;
}

/**
 * The time range of a page that is about one thing with a time of its own, an alert event (#792 §4.2): an
 * address without a range takes `range`, in place, so Back leads out of the page; one with a range keeps
 * it. While `follow`, a range that ends now goes on by itself every 30 s.
 */
import { useEffect } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { contextSearchString } from './contextSearch';
import { useIsLeaving } from './useLeaving';
import { useClock, useTimeContext } from './useTimeContext';

const FOLLOW_MS = 30_000;

/** True once the address holds a range. */
export function useRangeOf(
  range: { readonly from: string; readonly to: string } | null,
  follow: boolean,
): boolean {
  const [params] = useSearchParams();
  const { search, rest, refreshTick } = useTimeContext();
  const navigate = useNavigate();
  const { pathname, state } = useLocation() as { pathname: string; state: unknown };
  const clock = useClock();
  const isLeaving = useIsLeaving();
  const ready = params.has('from') && params.has('to');
  const next = range === null ? null : contextSearchString({ ...search, ...range }, rest);
  useEffect(() => {
    // A Back under way would end here: its place in the history would become this page.
    if (ready || next === null || isLeaving(pathname)) return;
    clock.tick();
    void navigate({ pathname, search: next }, { replace: true, state });
  }, [ready, next, clock, isLeaving, navigate, pathname, state]);
  // The header's own refresh, when it is on, does it already.
  const on = follow && ready && search.to === 'now' && search.refresh === 'off';
  useEffect(() => {
    if (!on) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') refreshTick();
    }, FOLLOW_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [on, refreshTick]);
  return ready;
}

/**
 * The Rules room's keys as React state (#528 §3.5): `q` (a search of 1 to 100 code points),
 * `link` (`linked` or `standalone`; absent = all) and `state` (one of the seven rule states,
 * #576 §4.6; absent = all), read from the URL's non-context keys; `set` navigates to the
 * canonical search with the time Context kept.
 */
import { useCallback, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { contextSearchString, type SearchParamPair } from './contextSearch';
import { useTimeContext } from './useTimeContext';

/** The seven rule states of the list (#576 §4.6). */
export const RULE_STATES = [
  'normal',
  'pending',
  'firing',
  'resolved',
  'nodata',
  'error',
  'paused',
] as const;
export type RuleStateFilter = (typeof RULE_STATES)[number];

export interface RuleListParams {
  /** '' = none. */
  readonly q: string;
  readonly link: 'all' | 'linked' | 'standalone';
  readonly board: string;
  readonly team: string;
  readonly folder: string;
  readonly kind: 'all' | 'threshold' | 'absence';
  readonly severity: 'all' | 'SEV1' | 'SEV2' | 'SEV3' | 'SEV4';
  readonly state: 'all' | RuleStateFilter;
}

export function readRuleListParams(rest: readonly SearchParamPair[]): RuleListParams {
  const get = (k: string): string | undefined => rest.find(([key]) => key === k)?.[1];
  const link = get('link');
  const state = RULE_STATES.find((x) => x === get('state')) ?? 'all';
  return {
    q: Array.from(get('q') ?? '')
      .slice(0, 100)
      .join(''),
    link: link === 'linked' || link === 'standalone' ? link : 'all',
    board: '',
    team: '',
    folder: '',
    kind: 'all',
    severity: 'all',
    state,
  };
}

export function writeRuleListParams(
  rest: readonly SearchParamPair[],
  p: RuleListParams,
): SearchParamPair[] {
  const out: SearchParamPair[] = rest.filter(([k]) => k !== 'q' && k !== 'link' && k !== 'state');
  if (p.link !== 'all') out.push(['link', p.link]);
  if (p.q !== '') out.push(['q', p.q]);
  if (p.state !== 'all') out.push(['state', p.state]);
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

export function useRuleListParams(): {
  readonly params: RuleListParams;
  readonly set: (p: Partial<RuleListParams>, o: { readonly replace: boolean }) => void;
} {
  const { search, rest } = useTimeContext();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const params = useMemo(() => readRuleListParams(rest), [rest]);
  const set = useCallback(
    (p: Partial<RuleListParams>, o: { readonly replace: boolean }) => {
      const next = contextSearchString(search, writeRuleListParams(rest, { ...params, ...p }));
      void navigate(pathname + next, { replace: o.replace });
    },
    [search, rest, params, navigate, pathname],
  );
  return useMemo(() => ({ params, set }), [params, set]);
}

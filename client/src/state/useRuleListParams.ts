/**
 * The Rules room's keys as React state (#528 §3.5): `q` (a search of 1 to 100 code points),
 * `link` (`linked`, `standalone`, or `unlinked` and `drifted`, #579; absent = all), `board`, `team` and `folder` (#529; a uid, off
 * `^[a-z0-9-]{1,40}$` read as none), `kind` (`threshold` or `absence`), `severity` (`SEV1`–`SEV4`)
 * and `state` (one of the seven rule states, #576 §4.6; absent = all), read from the URL's
 * non-context keys; `set` navigates to the canonical search (keys sorted) with the time Context
 * kept.
 */
import { useCallback, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { contextSearchString, type SearchParamPair } from './contextSearch';
import { useTimeContext } from './useTimeContext';

/** The eight rule states of the list (#576 §4.6). */
export const RULE_STATES = [
  'normal',
  'pending',
  'firing',
  'resolved',
  'nodata',
  'nolines',
  'error',
  'paused',
] as const;
export type RuleStateFilter = (typeof RULE_STATES)[number];

/** The kinds the list filters by (the v1 kinds) and the severities. */
export const RULE_KINDS = ['threshold', 'absence'] as const;
export const RULE_SEVERITIES = ['SEV1', 'SEV2', 'SEV3', 'SEV4'] as const;
/** The link filters (ALR-102): stored links or none, and a link in a state (#579). */
export const RULE_LINKS = ['linked', 'standalone', 'unlinked', 'drifted'] as const;

/** The keys of the Rules room, every one written only when not its default. */
export const RULE_LIST_KEYS = [
  'board',
  'folder',
  'kind',
  'link',
  'q',
  'severity',
  'state',
  'team',
] as const;

export interface RuleListParams {
  /** '' = none. */
  readonly q: string;
  readonly link: 'all' | (typeof RULE_LINKS)[number];
  /** A linked board's uid, an owner team and a folder uid; '' = none. */
  readonly board: string;
  readonly team: string;
  readonly folder: string;
  readonly kind: 'all' | (typeof RULE_KINDS)[number];
  readonly severity: 'all' | (typeof RULE_SEVERITIES)[number];
  readonly state: 'all' | RuleStateFilter;
}

/** The defaults: no filter. */
export const NO_RULE_FILTER: RuleListParams = {
  q: '',
  link: 'all',
  board: '',
  team: '',
  folder: '',
  kind: 'all',
  severity: 'all',
  state: 'all',
};

const UID = /^[a-z0-9-]{1,40}$/;

export function readRuleListParams(rest: readonly SearchParamPair[]): RuleListParams {
  const get = (k: string): string | undefined => rest.find(([key]) => key === k)?.[1];
  const uid = (k: string): string => {
    const v = get(k) ?? '';
    return UID.test(v) ? v : '';
  };
  return {
    q: Array.from(get('q') ?? '')
      .slice(0, 100)
      .join(''),
    link: RULE_LINKS.find((x) => x === get('link')) ?? 'all',
    board: uid('board'),
    team: uid('team'),
    folder: uid('folder'),
    kind: RULE_KINDS.find((x) => x === get('kind')) ?? 'all',
    severity: RULE_SEVERITIES.find((x) => x === get('severity')) ?? 'all',
    state: RULE_STATES.find((x) => x === get('state')) ?? 'all',
  };
}

export function writeRuleListParams(
  rest: readonly SearchParamPair[],
  p: RuleListParams,
): SearchParamPair[] {
  const keys: readonly string[] = RULE_LIST_KEYS;
  const out: SearchParamPair[] = rest.filter(([k]) => !keys.includes(k));
  for (const k of RULE_LIST_KEYS) {
    if (p[k] !== NO_RULE_FILTER[k]) out.push([k, p[k]]);
  }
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

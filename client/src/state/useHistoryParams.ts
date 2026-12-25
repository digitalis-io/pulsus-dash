/**
 * The alert history's keys as React state (#792 §3.5): `state`, `severity` (one each), `rule`, `label`
 * (repeated, `name=value` or `name!=value`) and `q`, read from the URL's non-context keys. A value
 * that isn't one reads as none. `alertLink` is what a message's link has to say (`app/alertLinks.ts`): other
 * filters drop it.
 */
import { useCallback, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router';
import type { EventState } from '../api/types';
import { contextSearchString, LINK_NOTICE_KEY, type SearchParamPair } from './contextSearch';
import { useTimeContext } from './useTimeContext';

export const EVENT_STATES = ['firing', 'resolved', 'interrupted', 'nodata', 'error'] as const;
export const EVENT_SEVERITIES = ['SEV1', 'SEV2', 'SEV3', 'SEV4'] as const;
const KEYS: readonly string[] = [LINK_NOTICE_KEY, 'label', 'q', 'rule', 'severity', 'state'];
const MAX_LABELS = 20;
const MAX_RULES = 50;
const MAX_LABEL_BYTES = 1024;

/** `name=value` or `name!=value`, as long as the server takes. */
export const isLabelFilter = (l: string): boolean =>
  /^[^=!][^=]*=/.test(l) && new TextEncoder().encode(l).length <= MAX_LABEL_BYTES;

export interface HistoryParams {
  readonly state: 'all' | EventState;
  readonly severity: 'all' | (typeof EVENT_SEVERITIES)[number];
  /** The rules' uids. */
  readonly rules: readonly string[];
  readonly labels: readonly string[];
  readonly q: string;
}

export const NO_HISTORY_FILTER: HistoryParams = {
  state: 'all',
  severity: 'all',
  rules: [],
  labels: [],
  q: '',
};

export function readHistoryParams(rest: readonly SearchParamPair[]): HistoryParams {
  const get = (k: string): string => rest.find(([key]) => key === k)?.[1] ?? '';
  return {
    state: EVENT_STATES.find((x) => x === get('state')) ?? 'all',
    severity: EVENT_SEVERITIES.find((x) => x === get('severity')) ?? 'all',
    rules: [
      ...new Set(
        rest.filter(([k, v]) => k === 'rule' && /^[a-z0-9-]{1,40}$/.test(v)).map(([, v]) => v),
      ),
    ].slice(0, MAX_RULES),
    labels: [
      ...new Set(rest.filter(([k, v]) => k === 'label' && isLabelFilter(v)).map(([, v]) => v)),
    ].slice(0, MAX_LABELS),
    q: Array.from(get('q').trim()).slice(0, 100).join(''),
  };
}

export function writeHistoryParams(
  rest: readonly SearchParamPair[],
  p: HistoryParams,
): SearchParamPair[] {
  const out: SearchParamPair[] = rest.filter(([k]) => !KEYS.includes(k));
  for (const l of p.labels) out.push(['label', l]);
  if (p.q !== '') out.push(['q', p.q]);
  for (const r of p.rules) out.push(['rule', r]);
  if (p.severity !== 'all') out.push(['severity', p.severity]);
  if (p.state !== 'all') out.push(['state', p.state]);
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

export function useHistoryParams(): {
  readonly params: HistoryParams;
  /** `live`: the range also ends now. */
  readonly set: (
    p: Partial<HistoryParams>,
    o: { readonly replace: boolean; readonly live?: boolean },
  ) => void;
} {
  const { search, rest } = useTimeContext();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const params = useMemo(() => readHistoryParams(rest), [rest]);
  const set = useCallback(
    (p: Partial<HistoryParams>, o: { readonly replace: boolean; readonly live?: boolean }) => {
      const next = contextSearchString(
        o.live === true ? { ...search, to: 'now' } : search,
        writeHistoryParams(rest, { ...params, ...p }),
      );
      void navigate(pathname + next, { replace: o.replace });
    },
    [search, rest, params, navigate, pathname],
  );
  return useMemo(() => ({ params, set }), [params, set]);
}

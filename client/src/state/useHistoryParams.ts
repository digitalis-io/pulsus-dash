/**
 * The alert history's keys as React state (#792 §3.5): `state`, `severity`, `rule` (one each), `label`
 * (repeated, `name=value` or `name!=value`) and `q`, read from the URL's non-context keys. A value
 * that isn't one reads as none.
 */
import { useCallback, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router';
import type { EventState } from '../api/types';
import { contextSearchString, type SearchParamPair } from './contextSearch';
import { useTimeContext } from './useTimeContext';

export const EVENT_STATES = ['firing', 'resolved', 'interrupted', 'nodata', 'error'] as const;
export const EVENT_SEVERITIES = ['SEV1', 'SEV2', 'SEV3', 'SEV4'] as const;

export interface HistoryParams {
  readonly state: 'all' | EventState;
  readonly severity: 'all' | (typeof EVENT_SEVERITIES)[number];
  /** A rule's uid; '' is none. */
  readonly rule: string;
  readonly labels: readonly string[];
  readonly q: string;
}

export const NO_HISTORY_FILTER: HistoryParams = {
  state: 'all',
  severity: 'all',
  rule: '',
  labels: [],
  q: '',
};

export function readHistoryParams(_rest: readonly SearchParamPair[]): HistoryParams {
  return { ...NO_HISTORY_FILTER, q: 'not read' };
}

export function writeHistoryParams(
  rest: readonly SearchParamPair[],
  _p: HistoryParams,
): SearchParamPair[] {
  return [...rest];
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

/**
 * The Explore › Logs keys as React state (IA-022, plan #66 Part C §3.1): read from the URL through
 * `logsParams.ts`; `set` navigates to the canonical search with the time Context kept.
 */
import { useCallback, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { contextSearchString } from './contextSearch';
import { readLogsParams, writeLogsParams, type LogsParams } from './logsParams';
import { useTimeContext } from './useTimeContext';

export function useLogsParams(): {
  readonly params: LogsParams;
  /** A new entry gets `state`; one that is replaced keeps its own. */
  readonly set: (
    p: Partial<LogsParams>,
    o: { readonly replace: boolean; readonly state?: unknown },
  ) => void;
} {
  const { search, rest } = useTimeContext();
  const navigate = useNavigate();
  const { pathname, state } = useLocation() as { pathname: string; state: unknown };
  const params = useMemo(() => readLogsParams(rest), [rest]);
  const set = useCallback(
    (p: Partial<LogsParams>, o: { readonly replace: boolean; readonly state?: unknown }) => {
      const next = contextSearchString(search, writeLogsParams(rest, { ...params, ...p }));
      void navigate(pathname + next, { replace: o.replace, state: o.replace ? state : o.state });
    },
    [search, rest, params, navigate, pathname, state],
  );
  return useMemo(() => ({ params, set }), [params, set]);
}

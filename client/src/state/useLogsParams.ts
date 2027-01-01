/**
 * The Explore › Logs keys as React state (IA-022, plan #66 Part C §3.1): read from the URL through
 * `logsParams.ts`; `set` navigates to the canonical search with the time Context kept.
 */
import { useCallback, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { contextSearchString } from './contextSearch';
import { readLogsParams, writeLogsParams, type LogsParams } from './logsParams';
import { readSaved, withSaved, type SavedParam } from './savedParam';
import { useTimeContext } from './useTimeContext';

/** `saved`: which saved query the address says that is of; absent: as it is. */
type LogsChange = Partial<LogsParams> & { readonly saved?: SavedParam | null };

export function useLogsParams(): {
  readonly params: LogsParams;
  readonly saved: SavedParam | null;
  readonly set: (p: LogsChange, o: { readonly replace: boolean }) => void;
} {
  const { search, rest } = useTimeContext();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const params = useMemo(() => readLogsParams(rest), [rest]);
  const saved = useMemo(() => readSaved(rest), [rest]);
  const set = useCallback(
    ({ saved: of, ...p }: LogsChange, o: { readonly replace: boolean }) => {
      const next = writeLogsParams(rest, { ...params, ...p });
      void navigate(
        pathname + contextSearchString(search, of === undefined ? next : withSaved(next, of)),
        { replace: o.replace },
      );
    },
    [search, rest, params, navigate, pathname],
  );
  return useMemo(() => ({ params, saved, set }), [params, saved, set]);
}

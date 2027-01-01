/** The logs of a box: what the logs call its attribute is asked of them, never known by name (SRF-085). */
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useApi } from '../../../app/providers';
import type { TraceAttribute } from '../../../api/traces';
import { tm } from '../../../i18n/messages.tracesMap';
import { contextSearchString, type ContextSearch } from '../../../state/contextSearch';
import { DEFAULT_LOGS, writeLogsParams } from '../../../state/logsParams';
import { selectorOf, type Logs } from '../one/useLogs';
import type { MapBox } from './boxes';
import type { ReadScope } from '../reads';

/** Null: it has none, for it isn't somewhere that steps ran, or several. */
export function useBoxLogs(
  s: ReadScope,
  search: ContextSearch,
  by: TraceAttribute,
  b: MapBox,
): Logs | null {
  const api = useApi();
  const isPlace =
    'key' in by && by.scope === 'resource' && b.recorded && b.joined === null && b.value !== null;
  const labels = useQuery({
    queryKey: ['traceLogLabels', s.tenant, s.range],
    enabled: isPlace,
    staleTime: Infinity,
    retry: false,
    queryFn: ({ signal }) => api.logLabels(s.tenant, { fromMs: s.from, toMs: s.to }, signal),
  });
  return useMemo(() => {
    if (!isPlace) return null;
    if (labels.isError) return { why: tm('logs.failed') };
    if (labels.data === undefined) return { why: tm('logs.wait') };
    const q = selectorOf([[by.key, b.value.value]], labels.data.values);
    if (q === null) return { why: tm('logs.no') };
    const query = contextSearchString(search, writeLogsParams([], { ...DEFAULT_LOGS, q }));
    return { href: `/t/${s.tenant}/query/logql${query}` };
  }, [isPlace, labels.isError, labels.data, by, b.value, s.tenant, search]);
}

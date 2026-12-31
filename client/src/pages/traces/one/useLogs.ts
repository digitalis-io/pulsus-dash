/**
 * The logs of a moment of a trace: five seconds around it, the trace's id, and those attributes of where the step ran that
 * the logs have a label for. Which ones that are is asked of the logs, never known by name (SRF-085).
 */
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useApi } from '../../../app/providers';
import { to } from '../../../i18n/messages.tracesOne';
import { contextSearchString } from '../../../state/contextSearch';
import { writeLogsParams, DEFAULT_LOGS } from '../../../state/logsParams';
import { printTimeExpr } from '../../../state/timeExpr';
import type { Pair, SpanDetail, TraceColumns } from '../../../traces/read/protocol';
import { startMs } from './useBefore';

const AROUND_MS = 5_000;
const HOUR = 3_600_000;

export type Logs = { readonly href: string } | { readonly why: string };

/** An attribute's name as a label may have it: letters, digits and "_". */
const asLabel = (key: string): string => key.replace(/[^A-Za-z0-9_]/g, '_');

/** The selector of the attributes that are labels, null when none is. */
export function selectorOf(resource: readonly Pair[], labels: readonly string[]): string | null {
  const known = new Set(labels);
  const parts = new Map<string, string>();
  for (const [key, value] of resource) {
    const label = [key, asLabel(key)].find((k) => known.has(k));
    if (label !== undefined && value !== '' && !parts.has(label))
      parts.set(label, JSON.stringify(value));
  }
  if (parts.size === 0) return null;
  return `{${[...parts].map(([k, v]) => `${k}=${v}`).join(', ')}}`;
}

export function useLogs(
  tenant: string,
  cols: TraceColumns,
  ns: number | null,
  detail: SpanDetail | 'loading' | 'dropped' | undefined,
  stands: boolean,
): Logs {
  const api = useApi();
  const start = startMs(cols);
  const labels = useQuery({
    queryKey: ['traceLogLabels', tenant, start],
    enabled: stands && start > HOUR,
    staleTime: Infinity,
    retry: false,
    queryFn: ({ signal }) =>
      api.logLabels(
        tenant,
        { fromMs: start - HOUR, toMs: start + Math.ceil(cols.length / 1e6) + AROUND_MS },
        signal,
      ),
  });
  return useMemo(() => {
    if (labels.isError) return { why: to('logs.failed') };
    if (labels.data === undefined || detail === undefined || detail === 'loading')
      return { why: to('logs.wait') };
    if (detail === 'dropped') return { why: to('logs.unread') };
    const selector = selectorOf(detail.resource, labels.data.values);
    if (selector === null || ns === null) return { why: to('logs.no') };
    const at = Math.round(start + ns / 1e6);
    const time = (ms: number): string => printTimeExpr({ kind: 'absolute', ms });
    const q = `${selector} |= ${JSON.stringify(cols.traceId)}`;
    const search = contextSearchString(
      { from: time(at - AROUND_MS), to: time(at + AROUND_MS), refresh: 'off' },
      writeLogsParams([], { ...DEFAULT_LOGS, q }),
    );
    return { href: `/t/${tenant}/query/logql${search}` };
  }, [labels.isError, labels.data, detail, ns, start, cols.traceId, tenant]);
}

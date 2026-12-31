/**
 * The log volume of Explore › Logs (plan #66 Part C §3.7; SRF-033, PRF-030): the URL text sent as
 * is (ADR-0021 §2) with the window and the step's width, as one TanStack query under the
 * `['data']` prefix: a newer key aborts the older request, and the shell's refresh cancels and
 * reruns it. The last success of the tenant is kept (D-RUN).
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';
import { useApi } from '../app/providers';
import type { LabelFilter } from '../api/types';
import type { VolumeResult } from '../data/decode';
import { useAnswers } from '../data/answered';
import { isShown } from '../data/isShown';
import { whenFree } from '../data/whenFree';
import type { StepWidth } from './stepWidth';

/** `['data', 'logs', 'volume', tenant, q, fromMs, toMs, stepMs]`: under the shell's refresh rule. */
export function logsVolumeKey(
  tenant: string,
  q: string,
  w: { readonly fromMs: number; readonly toMs: number },
  stepMs: number,
  filters = '[]',
): readonly unknown[] {
  const k = ['data', 'logs', 'volume', tenant, q, w.fromMs, w.toMs, stepMs];
  return filters === '[]' ? k : [...k, filters];
}

const NO_FILTERS: readonly LabelFilter[] = Object.freeze([]);

export interface LogsVolume {
  /** The last success of this tenant (D-RUN); null when `q` is ''. */
  readonly shown: VolumeResult | null;
  /** The current key's error; null when none or an `AbortError`. */
  readonly error: unknown;
  readonly fetching: boolean;
  /** `shown` answers the question asked now, or a refresh of it is out, and nothing failed (#888). */
  readonly settled: boolean;
  /** `shown` answers another question than the one asked now, whatever came of that. */
  readonly old: boolean;
  /** Cancels the key's request in flight, then fetches again. */
  rerun(): void;
  /** Cancels the key's request in flight; `enabled` says whether there is another. */
  stop(): void;
}

function isAbort(e: unknown): boolean {
  return e instanceof DOMException && e.name === 'AbortError';
}

interface Last {
  readonly tenant: string;
  /** The filters' JSON the result ran with (#193): it is never shown under another set. */
  readonly filters: string;
  readonly result: VolumeResult;
}

/** The filters' JSON of a `logsVolumeKey` (`[]` when the key has none). */
const keyFilters = (k: readonly unknown[]): unknown => (k.length > 8 ? k[8] : '[]');

export function useLogsVolume(a: {
  readonly tenant: string;
  readonly q: string;
  readonly window: { readonly fromMs: number; readonly toMs: number };
  readonly step: StepWidth | null;
  /** q not blank, no refusal, step known. */
  readonly enabled: boolean;
  /** The label filters (#193); absent = none. */
  readonly filters?: readonly LabelFilter[];
  /** The range as written: a refresh keeps it (#888); absent = the window's times. */
  readonly range?: string;
}): LogsVolume {
  const api = useApi();
  const queryClient = useQueryClient();
  const { tenant, q, step } = a;
  const { fromMs, toMs } = a.window;
  const stepMs = step?.stepMs ?? null;
  const filters = a.filters ?? NO_FILTERS;
  const fJson = JSON.stringify(filters.map((f) => [f.key, f.value]));
  const key = useMemo(
    () =>
      stepMs === null
        ? ['data', 'logs', 'volume', tenant, q, null]
        : logsVolumeKey(tenant, q, { fromMs, toMs }, stepMs, fJson),
    [tenant, q, fromMs, toMs, stepMs, fJson],
  );

  const query = useQuery({
    queryKey: key,
    enabled: a.enabled && step !== null,
    retry: false,
    structuralSharing: false,
    placeholderData: (prev: VolumeResult | undefined, prevQuery) =>
      prevQuery?.queryKey[3] === tenant && keyFilters(prevQuery.queryKey) === fJson
        ? prev
        : undefined,
    // `step` is part of the key through `stepMs`; its width changes only with the step.
    queryFn: ({ signal, queryKey }): Promise<VolumeResult> => {
      if (step === null) throw new Error('logs volume: a run without its step');
      // A refused one is asked for again while the page shows it (#813).
      return whenFree(
        signal,
        () => isShown(queryClient, queryKey),
        () =>
          api.queryVolume(
            tenant,
            {
              query: q,
              fromMs,
              toMs,
              widthPx: step.widthPx,
              ...(filters.length === 0 ? {} : { filters }),
            },
            signal,
          ),
      );
    },
  });

  const refetch = query.refetch;
  const rerun = useCallback(() => {
    void queryClient.cancelQueries({ queryKey: key, exact: true }).then(() => refetch());
  }, [queryClient, key, refetch]);

  const stop = useCallback(() => {
    void queryClient.cancelQueries({ queryKey: key, exact: true });
  }, [queryClient, key]);

  const [last, setLast] = useState<Last | null>(null);
  const data = query.data;
  // Kept while rendering (not in an effect): the last success of this key that is not a placeholder.
  if (
    data !== undefined &&
    !query.isPlaceholderData &&
    (last?.tenant !== tenant || last.filters !== fJson || last.result !== data)
  ) {
    setLast({ tenant, filters: fJson, result: data });
  }
  const kept = last?.tenant === tenant && last.filters === fJson ? last.result : null;
  const shown = q === '' ? null : query.isError ? kept : (data ?? kept);
  const error = query.isError && !isAbort(query.error) ? query.error : null;
  const range = a.range ?? `${String(fromMs)}|${String(toMs)}`;
  const question = JSON.stringify([tenant, q, fJson, range]);
  const own = data !== undefined && shown === data && !query.isPlaceholderData && !query.isError;
  const answers = useAnswers(shown, own, question);
  const settled = answers && !query.isError;
  const old = shown !== null && !answers;

  return useMemo(
    () => ({ shown, error, fetching: query.isFetching, settled, old, rerun, stop }),
    [shown, error, query.isFetching, settled, old, rerun, stop],
  );
}

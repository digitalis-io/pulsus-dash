/**
 * The fields of the lines that a query shows, and the values of one (T07-033): read after the lines, kept through an
 * auto-refresh, and read again when the query, the filters or the range change or somebody presses Refresh now. The
 * answer before stays until the next is there, marked as old.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useApi } from '../../app/providers';
import type { LogField, LogFieldsResult, LogFieldValuesResult } from '../../api/logFields';
import type { LabelFilter } from '../../api/types';
import { isShown } from '../../data/isShown';
import { whenFree } from '../../data/whenFree';

/** What is asked: everything but the field. */
export interface LogFieldsAsk {
  readonly tenant: string;
  readonly q: string;
  readonly window: { readonly fromMs: number; readonly toMs: number };
  /** The range as written and the presses of Refresh now: what a new read follows, unlike the window. */
  readonly range: string;
  readonly filters: readonly LabelFilter[];
}

const keyOf = (a: LogFieldsAsk): readonly unknown[] => [
  a.tenant,
  JSON.stringify(a.filters.map((f) => [f.key, f.value])),
  a.q,
  a.range,
];

const bodyOf = (a: LogFieldsAsk) => ({
  query: a.q,
  fromMs: a.window.fromMs,
  toMs: a.window.toMs,
  ...(a.filters.length === 0 ? {} : { filters: a.filters }),
});

/** Once read, an answer is good until something else is asked. */
const KEEP = { staleTime: Infinity, gcTime: 5 * 60_000, retry: false } as const;

export interface LogFields {
  /** The answer shown; with `old` that of the question before. */
  readonly answer: LogFieldsResult | null;
  readonly old: boolean;
  readonly loading: boolean;
  readonly failed: boolean;
  readonly retry: () => void;
}

/** `enabled`: the lines of the query are there. */
export function useLogFields(ask: LogFieldsAsk, enabled: boolean): LogFields {
  const api = useApi();
  const queryClient = useQueryClient();
  const query = useQuery({
    ...KEEP,
    queryKey: ['logFields', ...keyOf(ask)],
    enabled,
    // Another tenant's or another filter set's fields are never shown.
    placeholderData: (prev: LogFieldsResult | undefined, before) =>
      before?.queryKey[1] === ask.tenant && before.queryKey[2] === keyOf(ask)[1] ? prev : undefined,
    queryFn: async ({ signal, queryKey }) => {
      const fields = await api.logFields();
      return whenFree(
        signal,
        () => isShown(queryClient, queryKey),
        () => fields.fields(ask.tenant, bodyOf(ask), signal),
      );
    },
  });
  const { data, isPlaceholderData, isFetching, isError, refetch } = query;
  return useMemo(
    () => ({
      answer: data ?? null,
      old: isPlaceholderData,
      loading: isFetching,
      failed: isError,
      retry: () => {
        void refetch();
      },
    }),
    [data, isPlaceholderData, isFetching, isError, refetch],
  );
}

/** Values listed of an opened field. */
export const MOST_VALUES = 50;

export interface FieldValues {
  readonly answer: LogFieldValuesResult | null;
  readonly loading: boolean;
  readonly failed: boolean;
}

/** The values of a field over all lines of `ask`; null asks nothing. */
export function useFieldValues(
  ask: LogFieldsAsk,
  field: Pick<LogField, 'name' | 'source'> | null,
): FieldValues {
  const api = useApi();
  const { data, isFetching, isError } = useQuery({
    ...KEEP,
    queryKey: ['logFieldValues', ...keyOf(ask), field?.source, field?.name],
    enabled: field !== null && ask.q !== '',
    // The numbers of the same field stay until the new ones are there.
    placeholderData: (prev: LogFieldValuesResult | undefined, before) =>
      before?.queryKey[1] === ask.tenant &&
      before.queryKey[2] === keyOf(ask)[1] &&
      before.queryKey[5] === field?.source &&
      before.queryKey[6] === field?.name
        ? prev
        : undefined,
    queryFn: async ({ signal }) => {
      if (field === null) throw new Error('no field');
      const { name, source } = field;
      const fields = await api.logFields();
      const more = { field: name, source, limit: MOST_VALUES };
      return fields.values(ask.tenant, { ...bodyOf(ask), ...more }, signal);
    },
  });
  return { answer: data ?? null, loading: isFetching, failed: isError };
}

export interface Names {
  readonly values: readonly string[] | null;
  readonly loading: boolean;
  readonly failed: boolean;
  readonly retry: () => void;
}

const LABELS_FOR = 10 * 60_000;

/** The names of the labels, or with `name` the values of one, of the lines that `selector` (else any) selects. */
export function useLogLabels(
  a: Pick<LogFieldsAsk, 'tenant' | 'window' | 'range'>,
  name: string | null,
  selector: string,
  enabled: boolean,
): Names {
  const api = useApi();
  const { data, isFetching, isError, refetch } = useQuery({
    ...KEEP,
    staleTime: LABELS_FOR,
    queryKey: ['logLabels', a.tenant, a.range, name, selector],
    enabled,
    queryFn: async ({ signal }) => {
      const req = { ...a.window, ...(selector === '' ? {} : { query: selector }) };
      const r = await (name === null
        ? api.logLabels(a.tenant, req, signal)
        : api.logLabelValues(a.tenant, name, req, signal));
      return r.values;
    },
  });
  return useMemo(
    () => ({
      values: data ?? null,
      loading: isFetching,
      failed: isError,
      retry: () => {
        void refetch();
      },
    }),
    [data, isFetching, isError, refetch],
  );
}

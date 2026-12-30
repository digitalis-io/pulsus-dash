/**
 * The fields of the lines that a query shows, and the values of one (T07-033): read after the lines, kept through an
 * auto-refresh, and read again when the query, the filters or the range change or somebody presses Refresh now. The
 * answer before stays until the next is there, marked as old.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import type { Api } from '../../api/Api';
import { useApi } from '../../app/providers';
import type {
  LogField,
  LogFieldsRequest,
  LogFieldsResult,
  LogFieldValuesResult,
  LogSample,
} from '../../api/logFields';
import type { LabelFilter } from '../../api/types';
import { isShown } from '../../data/isShown';
import { whenFree } from '../../data/whenFree';

/** What is asked: everything but the field. */
export interface LogFieldsAsk {
  readonly tenant: string;
  readonly q: string;
  readonly window: { readonly fromMs: number; readonly toMs: number };
  /** The range as written: what a new read follows, unlike the window. */
  readonly range: string;
  /** The presses of Refresh now, which ask the same again. */
  readonly epoch: number;
  readonly filters: readonly LabelFilter[];
}

const keyOf = (a: LogFieldsAsk): readonly unknown[] => [
  a.tenant,
  JSON.stringify(a.filters.map((f) => [f.key, f.value])),
  a.q,
  a.range,
  a.epoch,
];

/** The most that the server looks for fields in (`maxFieldsRange`). */
const MOST_MS = 31 * 86_400_000;

/** The range is longer than that: the fields are those of its last 31 days, and whoever shows them says so. */
export const isCut = (w: LogFieldsAsk['window']): boolean => w.toMs - w.fromMs > MOST_MS;

const bodyOf = (a: LogFieldsAsk): LogFieldsRequest => ({
  query: a.q,
  fromMs: Math.max(a.window.fromMs, a.window.toMs - MOST_MS),
  toMs: a.window.toMs,
  ...(a.filters.length === 0 ? {} : { filters: a.filters }),
});

/** Once read, an answer is good until something else is asked. */
const KEEP = { staleTime: Infinity, gcTime: 5 * 60_000, retry: false } as const;

export interface LogFields {
  /** The answer shown; with `old` that of the question before. */
  readonly answer: LogFieldsResult | null;
  readonly old: boolean;
  /** The answer to this question isn't there yet. */
  readonly waiting: boolean;
  readonly loading: boolean;
  readonly failed: boolean;
  readonly retry: () => void;
}

/** Whether a placeholder answers another question than the one asked now; one from before a refresh asks the same. */
function useOld(data: unknown, isPlaceholder: boolean, question: string): boolean {
  const [about, setAbout] = useState<string | null>(null);
  if (data !== undefined && !isPlaceholder && about !== question) setAbout(question);
  return isPlaceholder && about !== question;
}

/** The lines of a query without one of its filters, as far as they are looked at. */
export async function readSample(
  api: Pick<Api, 'logFields'>,
  a: LogFieldsAsk,
  signal: AbortSignal,
): Promise<LogSample> {
  return (await (await api.logFields()).fields(a.tenant, bodyOf(a), signal)).sample;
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
  const old = useOld(data, isPlaceholderData, JSON.stringify([ask.q, ask.range]));
  const waiting = isPlaceholderData;
  return useMemo(
    () => ({
      answer: data ?? null,
      old,
      waiting,
      loading: isFetching,
      failed: isError,
      retry: () => {
        void refetch();
      },
    }),
    [data, old, waiting, isFetching, isError, refetch],
  );
}

/** Values listed of an opened field. */
export const MOST_VALUES = 50;

export interface FieldValues {
  /** With `old` that of the question before. */
  readonly answer: LogFieldValuesResult | null;
  readonly old: boolean;
  readonly loading: boolean;
  readonly failed: boolean;
}

/** The values of a field over all lines of `ask`; null asks nothing. */
export function useFieldValues(
  ask: LogFieldsAsk,
  field: Pick<LogField, 'name' | 'source'> | null,
): FieldValues {
  const api = useApi();
  const { data, isPlaceholderData, isFetching, isError } = useQuery({
    ...KEEP,
    queryKey: ['logFieldValues', ...keyOf(ask), field?.source, field?.name],
    enabled: field !== null && ask.q !== '',
    // The numbers of the same field stay until the new ones are there.
    placeholderData: (prev: LogFieldValuesResult | undefined, before) =>
      before?.queryKey[1] === ask.tenant &&
      before.queryKey[2] === keyOf(ask)[1] &&
      before.queryKey[6] === field?.source &&
      before.queryKey[7] === field?.name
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
  const question = JSON.stringify([ask.q, ask.range, field?.source, field?.name]);
  const old = useOld(data, isPlaceholderData, question);
  return { answer: data ?? null, old, loading: isFetching, failed: isError };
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
  a: Pick<LogFieldsAsk, 'tenant' | 'window' | 'range' | 'epoch'>,
  name: string | null,
  selector: string,
  enabled: boolean,
): Names {
  const api = useApi();
  const { data, isFetching, isError, refetch } = useQuery({
    ...KEEP,
    staleTime: LABELS_FOR,
    queryKey: ['logLabels', a.tenant, name, selector, a.range, a.epoch],
    enabled,
    placeholderData: (prev: readonly string[] | undefined, before) =>
      before?.queryKey[1] === a.tenant && before.queryKey[2] === name ? prev : undefined,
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

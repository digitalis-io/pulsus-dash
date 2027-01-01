/**
 * The reads of the map (T07-039). What is asked anew by the clock waits until the answer before it is there: a map may take
 * longer than the page's refresh, and would never come otherwise. What was there stays until then, and while another question is
 * read `isOld` says so. With over 60 boxes what joins them is asked before they are shown, so that nothing is joined twice.
 */
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { Api } from '../../../api/Api';
import { attributeText, type Calls, type TraceAttribute } from '../../../api/traces';
import { whenFree } from '../../../data/whenFree';
import { mapOf, type MapData } from './boxes';
import { MOST_BOXES, secondBy, secondOf, type Second } from './fold';

const KEEP_MS = 5 * 60_000;
/** As many as the server reads. */
const TRACES = 1000;
/** A line of `groups` for each value and the second one. */
const GROUPED = 500;

const KEPT = { staleTime: KEEP_MS, gcTime: KEEP_MS, retry: false } as const;

export interface MapScope {
  readonly api: Api;
  readonly tenant: string;
  /** The range as written. */
  readonly range: string;
  readonly from: number;
  readonly to: number;
}

export interface MapAnswer {
  readonly data: MapData;
  /** What joins them; null: nothing does, or needs to. */
  readonly second: Second | null;
  readonly by: TraceAttribute;
  readonly outside: readonly TraceAttribute[];
  /** From how many requests the calls are counted. */
  readonly traces: number;
  readonly isCut: boolean;
  /** What is missing; and what there is to know besides. */
  readonly warnings: readonly string[];
  readonly infos: readonly string[];
  /** What it was asked for. */
  readonly question: string;
}

/** What tells the steps of these traces apart. */
export const useSplits = (s: MapScope, query: string, isWanted: boolean) =>
  useQuery({
    ...KEPT,
    queryKey: ['traceSplits', s.tenant, s.range, query],
    enabled: isWanted,
    queryFn: async ({ signal }) =>
      (await s.api.traces()).splits(s.tenant, { query, from: s.from, to: s.to }, signal),
  });

export const useTags = (s: MapScope, isWanted: boolean) =>
  useQuery({
    ...KEPT,
    queryKey: ['traceTags', s.tenant],
    enabled: isWanted,
    queryFn: async ({ signal }) => (await s.api.traces()).tags(s.tenant, undefined, signal),
  });

interface Asked {
  readonly question: string;
  readonly query: string;
  readonly by: TraceAttribute | null;
  readonly outside: TraceAttribute | null;
  readonly from: number;
  readonly to: number;
  readonly epoch: string;
}

async function secondFor(
  api: Api,
  tenant: string,
  a: Asked,
  by: TraceAttribute,
  c: Calls,
  signal: AbortSignal,
): Promise<Second | null> {
  const n = c.nodes.filter((x) => x.recorded).length;
  if (c.nodes.length <= MOST_BOXES) return null;
  const { query, from, to } = a;
  try {
    const t = await api.traces();
    const { items } = await t.splits(tenant, { query, from, to }, signal);
    const other = secondBy(items, by, n);
    // More values than an answer has rows are refused, and then none would be joined.
    if (other === null || n > GROUPED) return null;
    const g = await t.groups(tenant, { query: '{ }', from, to, by: [by, other] }, signal);
    return secondOf(other, g.rows);
  } catch (e) {
    if (signal.aborted) throw e;
    // They are joined by their distance from the entry instead.
    return null;
  }
}

export function useMap(
  s: MapScope,
  q: {
    readonly query: string;
    readonly by: TraceAttribute | null;
    readonly outside: TraceAttribute | null;
  },
  epoch: string,
  isWanted: boolean,
) {
  const { query, by, outside } = q;
  const question = JSON.stringify([
    s.tenant,
    s.range,
    query,
    by === null ? '' : attributeText(by),
    outside === null ? '' : attributeText(outside),
  ]);
  const now: Asked = { question, query, by, outside, from: s.from, to: s.to, epoch };
  const [asked, setAsked] = useState(now);
  const read = useQuery({
    queryKey: ['traceCalls', asked.question, asked.from, asked.to, asked.epoch],
    enabled: isWanted && asked.by !== null,
    staleTime: Infinity,
    gcTime: 60_000,
    retry: false,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }): Promise<MapAnswer> => {
      const { by, from, to, outside } = asked;
      if (by === null) throw new Error('nothing to tell apart by');
      const t = await s.api.traces();
      const c = await whenFree(
        signal,
        () => !signal.aborted,
        () =>
          t.calls(
            s.tenant,
            {
              query: asked.query,
              from,
              to,
              split: by,
              traces: TRACES,
              ...(outside === null ? {} : { outside }),
            },
            signal,
          ),
      );
      const second = await secondFor(s.api, s.tenant, asked, by, c, signal);
      const { truncated: isCut, warnings, infos } = c.completeness;
      return {
        data: mapOf(c),
        second,
        by,
        outside: c.outside ?? [],
        traces: c.traces,
        isCut,
        warnings,
        infos,
        question: asked.question,
      };
    },
  });
  // An answer that fails leaves the one before.
  const [last, setLast] = useState<MapAnswer | null>(null);
  if (read.data !== undefined && read.data !== last) setLast(read.data);
  const answer = read.data ?? last;
  const isOther = asked.question !== question;
  const isLater = asked.epoch !== epoch || asked.from !== s.from || asked.to !== s.to;
  if (isOther || (isLater && !read.isFetching)) setAsked(now);
  return {
    answer,
    isReading: read.isFetching,
    isOld: answer !== null && answer.question !== question,
    error: isOther ? null : read.error,
    retry: (): void => void read.refetch(),
  };
}

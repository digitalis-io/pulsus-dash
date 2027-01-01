/**
 * The reads of the map (T07-039). What is asked anew by the clock waits until the answer before it is there: a map may take
 * longer than the page's refresh, and would never come otherwise. What was there stays until then, and while another question is
 * read `isOld` says so. With over 60 boxes what joins them is asked before they are shown, so that nothing is joined twice.
 */
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { attributeText, type TraceAttribute } from '../../../api/traces';
import { ask, splitsQuery, type ReadScope } from '../reads';
import { mapOf, type MapData } from './boxes';
import type { Second } from './fold';
import { Joined } from './join';

/** As many as the server reads. */
const TRACES = 1000;

export interface MapAnswer {
  readonly data: MapData;
  /** What joins them; null: only how far in they are, or nothing needs to. */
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

interface Asked {
  readonly question: string;
  readonly query: string;
  readonly by: TraceAttribute | null;
  readonly outside: TraceAttribute | null;
  readonly from: number;
  readonly to: number;
  readonly epoch: string;
}

export function useMap(
  s: ReadScope,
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
  const queryClient = useQueryClient();
  // What joins the boxes of the question that is asked.
  const [joins] = useState(() => new Map<string, Joined>());
  const read = useQuery({
    queryKey: ['traceCalls', asked.question, asked.from, asked.to, asked.epoch],
    enabled: isWanted && asked.by !== null,
    staleTime: Infinity,
    gcTime: 60_000,
    retry: false,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }): Promise<MapAnswer> => {
      const { by, query, from, to, outside } = asked;
      if (by === null) throw new Error('nothing to tell apart by');
      const own = outside === null ? {} : { outside };
      const c = await ask(s, 'calls', signal, (t) =>
        t.calls(s.tenant, { query, from, to, split: by, traces: TRACES, ...own }, signal),
      );
      let joined = joins.get(asked.question);
      if (joined === undefined) {
        joins.clear();
        joins.set(asked.question, (joined = new Joined()));
      }
      const second = await joined.read(
        by,
        c.nodes,
        {
          splits: () => queryClient.query(splitsQuery(s, query)),
          groups: (text, of) =>
            ask(s, 'groups', signal, (t) =>
              t.groups(s.tenant, { query: text, from, to, by: [...of] }, signal),
            ),
        },
        signal,
      );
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

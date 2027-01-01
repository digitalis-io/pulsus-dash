/**
 * The reads of the map (T07-039). What is asked anew by the clock waits until the answer before it is there: a map may take
 * longer than the page's refresh, and would never come otherwise. What was there stays until then, and while another question is
 * read `isOld` says so. With over 60 boxes what joins them is asked before they are shown, so that nothing is joined twice.
 * A question without a map yet gets a first one from few requests, `isPart`, which that of all replaces.
 */
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { attributeText, type TraceAttribute } from '../../../api/traces';
import { ask, onceMore, splitsQuery, type ReadScope } from '../reads';
import { mapOf, type MapData } from './boxes';
import type { Second } from './fold';
import { Joined } from './join';

/** As many as the server reads. */
const TRACES = 1000;
/** For a first map: one read of steps at the source. */
const FIRST = 100;
/** So long it has the source to itself, ms; then the whole map is asked for beside it. */
const ALONE_MS = 5_000;

export interface MapAnswer {
  readonly data: MapData;
  /** What joins them; null: only how far in they are, or nothing needs to. */
  readonly second: Second | null;
  readonly by: TraceAttribute;
  readonly outside: readonly TraceAttribute[];
  /** From how many requests the calls are counted. */
  readonly traces: number;
  /** A first one: that of all requests is being read, or couldn't be. */
  readonly isPart: boolean;
  readonly isCut: boolean;
  /** What is missing; and what there is to know besides. */
  readonly warnings: readonly string[];
  readonly infos: readonly string[];
  /** What it was asked for, and at which refresh. */
  readonly question: string;
  readonly at: string;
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

const atOf = (a: Asked): string => `${String(a.from)} ${String(a.to)} ${a.epoch}`;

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
  const [first, setFirst] = useState<MapAnswer | null>(null);
  // The last question that had a map: a refresh, or another try, goes on from there.
  const [begun] = useState(() => ({ question: '' }));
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
      const mapFrom = async (traces: number, signal: AbortSignal): Promise<MapAnswer> => {
        const read = () =>
          ask(s, 'calls', signal, (t) =>
            t.calls(s.tenant, { query, from, to, split: by, traces, ...own }, signal),
          );
        const c = await (traces === FIRST ? onceMore(signal, read) : read());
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
          isPart: traces < TRACES,
          isCut,
          warnings,
          infos,
          question: asked.question,
          at: atOf(asked),
        };
      };
      if (begun.question === asked.question) return mapFrom(TRACES, signal);
      const early = new AbortController();
      const end = (): void => {
        early.abort();
      };
      signal.addEventListener('abort', end, { once: true });
      let timer: number | undefined;
      try {
        // Its failure is none: the whole one comes all the same. Nor is it an answer that there is nothing.
        const got = mapFrom(FIRST, early.signal).then(
          (a) => {
            if (early.signal.aborted || a.data.boxes.length === 0) return;
            begun.question = asked.question;
            setFirst(a);
          },
          () => undefined,
        );
        await Promise.race([
          got,
          new Promise((done) => {
            timer = window.setTimeout(done, ALONE_MS);
          }),
        ]);
        const all = await mapFrom(TRACES, signal);
        begun.question = asked.question;
        return all;
      } finally {
        window.clearTimeout(timer);
        signal.removeEventListener('abort', end);
        end();
      }
    },
  });
  // An answer that fails leaves the one before.
  const [last, setLast] = useState<MapAnswer | null>(null);
  if (read.data !== undefined && read.data !== last) setLast(read.data);
  const whole = read.data ?? last;
  const newest =
    first !== null && first.question === asked.question && whole?.question !== asked.question
      ? first
      : whole;
  // The whole map waits until it can replace the first one without moving what is read: the map says when. The next refresh doesn't wait for that.
  const [shown, setShown] = useState(newest);
  const isHeld =
    shown !== null &&
    newest !== null &&
    shown.isPart &&
    !newest.isPart &&
    shown.question === newest.question &&
    newest.at === atOf(asked);
  if (newest !== shown && !isHeld) setShown(newest);
  const answer = isHeld ? shown : newest;
  const isOther = asked.question !== question;
  const isLater = asked.epoch !== epoch || asked.from !== s.from || asked.to !== s.to;
  if (isOther || (isLater && !read.isFetching)) setAsked(now);
  return {
    answer,
    /** The whole map, while `answer` is still the first one; `take` shows it. */
    next: isHeld ? newest : null,
    take: (): void => {
      setShown(newest);
    },
    isReading: read.isFetching,
    isOld: answer !== null && answer.question !== question,
    error: isOther ? null : read.error,
    retry: (): void => void read.refetch(),
  };
}

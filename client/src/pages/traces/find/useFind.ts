/**
 * The reads of the find page (T07-039), at most four at once behind its gate: the picture and the traces first, then what the
 * list by an attribute needs, last the day before. None waits for one that it doesn't need, and each fails by itself. What was
 * there stays until the next answer is, and `isOld` says that it is of another query.
 */
import { keepPreviousData, queryOptions, useQuery, type QueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { Api } from '../../../api/Api';
import {
  attributeText,
  type Groups,
  type TraceAttribute,
  type TracesApi,
  type TraceSummary,
} from '../../../api/traces';
import { whenFree } from '../../../data/whenFree';
import type { ReadGate } from '../../../explore/query/readGate';
import type { TraceSelected } from '../../../state/tracesParams';
import type { Reading } from '../../../traces/query/read';
import { answersText, listText, pictureText, searchText, uncounted } from './asks';
import {
  countIn,
  gridOfSeries,
  gridOfTraces,
  startOf,
  type DurationGrid,
  type GridTime,
} from './bucketGrid';

const DAY = 86_400_000;
/** Above it the list waits until somebody asks for it. */
const LONG = 7 * DAY;
/** Traces of the list, and as many as it takes when that is all there are. */
const LISTED = 50;
const ALL = 200;
const MORE = 10;
/** The most that a search gives. */
export const MOST = 1000;
/** Attributes and values change seldom. */
const KEEP_MS = 5 * 60_000;
/** Values that are offered. */
const VALUES = 1000;

export interface FindScope {
  readonly api: Api;
  readonly gate: ReadGate;
  readonly queryClient: QueryClient;
  readonly tenant: string;
  /** The range as written. */
  readonly range: string;
  readonly from: number;
  readonly to: number;
  /** Another one asks for everything anew. */
  readonly epoch: string;
}

/** What is asked for first starts first. */
const RANK = {
  picture: 0,
  traces: 0,
  tags: 1,
  splits: 1,
  groups: 2,
  values: 0,
  counts: 1,
  before: 4,
};

function ask<T>(
  s: FindScope,
  rank: keyof typeof RANK,
  signal: AbortSignal,
  send: (t: TracesApi) => Promise<T>,
): Promise<T> {
  return s.gate.run(RANK[rank], signal, async () => {
    const t = await s.api.traces();
    return whenFree(
      signal,
      () => !signal.aborted,
      () => send(t),
    );
  });
}

const KEPT = { staleTime: KEEP_MS, gcTime: KEEP_MS, retry: false } as const;
/** Asked anew by its key alone. */
const FRESH = { staleTime: Infinity, gcTime: 60_000, retry: false } as const;

export const useTags = (s: FindScope) =>
  useQuery({
    ...KEPT,
    queryKey: ['traceTags', s.tenant],
    queryFn: ({ signal }) => ask(s, 'tags', signal, (t) => t.tags(s.tenant, undefined, signal)),
  });

/** What tells the steps of these traces apart. */
export const useSplits = (s: FindScope, query: string, isWanted: boolean) =>
  useQuery({
    ...KEPT,
    queryKey: ['traceSplits', s.tenant, s.range, query],
    enabled: isWanted,
    queryFn: ({ signal }) =>
      ask(s, 'splits', signal, (t) =>
        t.splits(s.tenant, { query, from: s.from, to: s.to }, signal),
      ),
  });

export const valuesQuery = (s: FindScope, of: TraceAttribute | null) =>
  queryOptions({
    ...KEPT,
    queryKey: ['traceValues', s.tenant, s.range, of === null ? '' : attributeText(of)],
    enabled: of !== null,
    queryFn: ({ signal }) =>
      ask(s, 'values', signal, (t) =>
        t.values(
          s.tenant,
          of ?? { intrinsic: 'name' },
          { from: s.from, to: s.to, limit: VALUES },
          signal,
        ),
      ),
  });

/** How many steps have each value, of those that the rest of the query leaves. */
export const useCounts = (s: FindScope, of: TraceAttribute | null, query: string | null) =>
  useQuery({
    ...KEPT,
    queryKey: ['traceCounts', s.tenant, s.range, query, of === null ? '' : attributeText(of)],
    enabled: of !== null && query !== null,
    queryFn: ({ signal }) =>
      ask(s, 'counts', signal, (t) =>
        t.groups(
          s.tenant,
          {
            query: query ?? '',
            from: s.from,
            to: s.to,
            by: [of ?? { intrinsic: 'name' }],
          },
          signal,
        ),
      ),
  });

export interface Picture {
  readonly grid: DurationGrid;
  /** Of which text. */
  readonly query: string;
  /** The traces it was made from, where the source can't count; null: all were counted. */
  readonly traces: readonly TraceSummary[] | null;
  /** There were more. */
  readonly isCut: boolean;
  readonly notes: readonly string[];
}

/** The query is one for numbers over time, which only a text that is typed can be. */
export class NumbersOnly extends Error {}

/** What the server says of an answer: what is missing first. */
export const notesOf = (c: Groups['completeness']): readonly string[] => [
  ...c.warnings,
  ...c.infos,
];

function usePicture(s: FindScope, r: Reading, t: GridTime | null) {
  const own = uncounted(r) === null;
  const query = own ? pictureText(r) : r.text;
  return useQuery({
    ...FRESH,
    queryKey: ['tracePicture', s.tenant, query, t?.step ?? 0, s.from, s.to, s.epoch],
    enabled: t !== null,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }): Promise<Picture> => {
      if (t === null) throw new Error('no width');
      const a = await ask(s, 'picture', signal, (api) =>
        api.range(
          s.tenant,
          {
            query,
            from: t.from,
            to: t.to,
            width_px: Math.ceil((t.to - t.from) / t.step),
            ...(own ? { min_step_ms: t.step } : { limit: MOST }),
          },
          signal,
        ),
      );
      // That a search has more is said by its number.
      const notes = a.kind === 'series' ? notesOf(a.completeness) : a.completeness.warnings;
      const isCut = a.completeness.truncated;
      if (a.kind === 'series') {
        if (!own) throw new NumbersOnly();
        return { grid: gridOfSeries(a, t), query, traces: null, isCut, notes };
      }
      return { grid: gridOfTraces(a.traces, t), query, traces: a.traces, isCut, notes };
    },
  });
}

export interface Listed {
  readonly traces: readonly TraceSummary[];
  readonly isCut: boolean;
  readonly query: string;
  /** What is missing. */
  readonly notes: readonly string[];
}

/** How many to ask for: all of them, when it is known that they are few. */
function limitOf(p: Picture | undefined, sel: TraceSelected | null): number {
  if (p === undefined) return LISTED;
  const n = sel === null ? p.grid.total : countIn(p.grid, sel);
  // A few more: some may have come since they were counted.
  return n > LISTED && n <= (sel === null ? ALL : MOST - MORE) ? n + MORE : LISTED;
}

function useListed(
  s: FindScope,
  r: Reading,
  t: GridTime | null,
  sel: TraceSelected | null,
  p: Picture | undefined,
) {
  const own = uncounted(r) === null;
  const query = searchText(r, sel);
  const limit = limitOf(p, sel);
  // The time that was asked for, or that of the cells: the picture may begin and end a little beyond the former.
  const { from, to } = sel ?? s;
  return useQuery({
    ...FRESH,
    queryKey: ['traceList', s.tenant, query, from, to, limit, s.from, s.to, s.epoch],
    enabled: own && t !== null,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }): Promise<Listed> => {
      const a = await ask(s, 'traces', signal, (api) =>
        api.range(s.tenant, { query, from, to, width_px: 1, limit }, signal),
      );
      if (a.kind === 'series') throw new NumbersOnly();
      const { truncated: isCut, warnings: notes } = a.completeness;
      return { traces: a.traces, isCut, query, notes };
    },
  });
}

interface Grouped extends Groups {
  /** What was asked for, and the text that was counted. */
  readonly asked: string;
  readonly query: string;
  readonly by: string;
}

function useGroups(s: FindScope, r: Reading, by: TraceAttribute | null, isWanted: boolean) {
  const can = uncounted(r) === null && by !== null && isWanted;
  const query = by === null ? '' : listText(r, by);
  const name = by === null ? '' : attributeText(by);
  const key = [s.tenant, query, name, s.from, s.to, s.epoch];
  const groups = useQuery({
    ...FRESH,
    queryKey: ['traceGroups', ...key],
    enabled: can,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }): Promise<Grouped> => {
      const send = (text: string) =>
        ask(s, 'groups', signal, (t) =>
          t.groups(
            s.tenant,
            { query: text, from: s.from, to: s.to, by: by === null ? [] : [by], points: 24 },
            signal,
          ),
        );
      const answers = by === null ? null : answersText(query, by);
      if (answers !== null) {
        const a = await send(answers);
        if (a.rows.length > 0) return { ...a, asked: query, query: answers, by: name };
      }
      return { ...(await send(query)), asked: query, query, by: name };
    },
  });
  const now = groups.isPlaceholderData ? undefined : groups.data;
  const before = useQuery({
    ...FRESH,
    queryKey: ['traceGroups', 'before', now?.query, ...key],
    enabled: can && now !== undefined && now.rows.length > 0,
    queryFn: ({ signal }) =>
      ask(s, 'before', signal, (t) =>
        t.groups(
          s.tenant,
          {
            query: now?.query ?? '',
            from: s.from - DAY,
            to: s.to - DAY,
            by: by === null ? [] : [by],
          },
          signal,
        ),
      ),
  });
  return { groups, before, name };
}

/** How a read stands, for its own part of the page. */
export interface ReadState {
  /** Nothing has come yet. */
  readonly isReading: boolean;
  readonly error: unknown;
  readonly retry: () => void;
  /** What shows is of another query. */
  readonly isOld: boolean;
}

export function useFind(a: {
  readonly scope: FindScope;
  readonly reading: Reading;
  readonly time: GridTime | null;
  readonly sel: TraceSelected | null;
  readonly by: TraceAttribute | null;
  /** The list was asked for, though the time is long. */
  readonly isLongWanted: boolean;
}) {
  const { scope: s, reading: r, time, sel, by } = a;
  const isLong = s.to - s.from > LONG && !a.isLongWanted;
  const picture = usePicture(s, r, time);
  const p = picture.data;
  const isOwn = p !== undefined && p.query === (uncounted(r) === null ? pictureText(r) : r.text);
  const list = useListed(s, r, time, sel, isOwn ? p : undefined);
  const { groups, before, name } = useGroups(s, r, by, !isLong);

  const sampled = p?.traces ?? null;
  const own = uncounted(r) === null;
  const listed = useMemo<Listed | null>(() => {
    if (own) return list.data ?? null;
    if (sampled === null || p === undefined) return null;
    const some = sampled.filter(
      (t) =>
        sel === null ||
        (startOf(t) >= sel.from &&
          startOf(t) < sel.to &&
          t.duration_ns > sel.min &&
          t.duration_ns <= sel.max),
    );
    return { traces: some, isCut: p.isCut, query: p.query, notes: p.notes };
  }, [own, list.data, sampled, p, sel]);

  const state = (
    q: { isPending: boolean; error: unknown; refetch: () => unknown },
    isOld: boolean,
  ): ReadState => ({
    isReading: q.isPending && q.error === null,
    error: q.error,
    retry: () => void q.refetch(),
    isOld,
  });
  const g = groups.data?.by === name ? groups.data : undefined;
  return {
    picture: p ?? null,
    pictureState: state(picture, p !== undefined && !isOwn),
    listed,
    listState: own
      ? state(list, list.data !== undefined && list.data.query !== searchText(r, sel))
      : state(picture, p !== undefined && !isOwn),
    groups: g ?? null,
    groupsState: state(groups, by !== null && g !== undefined && g.asked !== listText(r, by)),
    before: before.data ?? null,
    // A part of that day would look like growth.
    beforeIs:
      before.isError || before.data?.completeness.truncated === true
        ? ('failed' as const)
        : before.data === undefined
          ? ('reading' as const)
          : before.data.rows.length === 0
            ? ('none' as const)
            : ('there' as const),
    isLong,
  };
}
export type Found = ReturnType<typeof useFind>;

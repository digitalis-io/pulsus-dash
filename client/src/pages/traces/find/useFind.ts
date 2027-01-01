/**
 * The reads of the find page (T07-039), at most four at once behind its gate: the picture and the traces first, then what the
 * list by an attribute needs, last the day before. None waits for one that it doesn't need, and each fails by itself.
 *
 * Each answer is kept with what it was asked for (`Asked`), and stays until the next one is there, so a refresh shows nothing
 * of its own. `isOld` says that it is of another query, time or selection; it has its own range (`of`), and whatever is worked
 * out from it uses that one. Another tenant has a page of its own.
 */
import { keepPreviousData, queryOptions, useQuery, type QueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import type { Api } from '../../../api/Api';
import type { Annotation } from '../../../api/types';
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
import { readQuery, type Reading } from '../../../traces/query/read';
import { answersText, listText, pictureText, searchText, uncounted } from './asks';
import {
  countOf,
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
const MOST = 1000;
/** So many surely fit into one. */
export const MOST_LISTED = MOST - MORE;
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

/** What an answer is of. */
export interface Asked {
  /** The query, the time as it is written, and what else was asked for: the same after a refresh. */
  readonly id: string;
  readonly from: number;
  readonly to: number;
}
const idOf = (...of: readonly unknown[]): string => JSON.stringify(of);

/** What a read last came to: an answer, or why there is none. */
interface Last<T> {
  readonly of: Asked;
  readonly data: T | undefined;
  readonly error: unknown;
}

/** The last answer or failure of a read, until the next one is there. `of`: what `read` asks for now. */
function useLast<T>(
  read: { readonly data: T | undefined; readonly error: unknown },
  of: Asked,
): Last<T> | null {
  const [last, setLast] = useState<Last<T> | null>(null);
  const { data, error } = read;
  if (data === undefined && error === null) return last;
  if (
    last !== null &&
    last.data === data &&
    last.error === error &&
    last.of.id === of.id &&
    last.of.from === of.from &&
    last.of.to === of.to
  )
    return last;
  const now = { of, data, error };
  setLast(now);
  return now;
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
    // What the list is by stays until another time says otherwise.
    placeholderData: keepPreviousData,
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

async function readPicture(
  s: FindScope,
  query: string,
  t: GridTime,
  isCounted: boolean,
  signal: AbortSignal,
): Promise<Picture> {
  const a = await ask(s, 'picture', signal, (api) =>
    api.range(
      s.tenant,
      {
        query,
        from: t.from,
        to: t.to,
        width_px: Math.ceil((t.to - t.from) / t.step),
        ...(isCounted ? { min_step_ms: t.step } : { limit: MOST }),
      },
      signal,
    ),
  );
  // That a search has more is said by its number.
  const notes = a.kind === 'series' ? notesOf(a.completeness) : a.completeness.warnings;
  const isCut = a.completeness.truncated;
  if (a.kind === 'series') {
    if (!isCounted) throw new NumbersOnly();
    return { grid: gridOfSeries(a, t), traces: null, isCut, notes };
  }
  return { grid: gridOfTraces(a.traces, t), traces: a.traces, isCut, notes };
}

/** The picture of a selection alone, counted by the source: also of durations between two rows of the whole one. */
export function readSelected(
  s: FindScope,
  r: Reading,
  sel: TraceSelected,
  step: number,
  signal: AbortSignal,
): Promise<Picture> {
  const query = pictureText(readQuery(searchText(r, sel)));
  return readPicture(s, query, { from: sel.from, to: sel.to, step }, true, signal);
}

function usePicture(s: FindScope, r: Reading, t: GridTime | null) {
  const isCounted = uncounted(r) === null;
  const query = isCounted ? pictureText(r) : r.text;
  const read = useQuery({
    ...FRESH,
    queryKey: ['tracePicture', s.tenant, query, t?.step ?? 0, s.from, s.to, s.epoch],
    enabled: t !== null,
    queryFn: ({ signal }) => {
      if (t === null) throw new Error('no width');
      return readPicture(s, query, t, isCounted, signal);
    },
  });
  const of = { id: idOf(s.range, query), from: s.from, to: s.to };
  return { read, of, last: useLast(read, of) };
}

export interface Listed {
  readonly traces: readonly TraceSummary[];
  readonly isCut: boolean;
  /** How many traces the search gave that they are chosen from; null: they are all that it gave. */
  readonly among: number | null;
  /** What is missing. */
  readonly notes: readonly string[];
}

/** How many to ask for: all of them, when it is known that they are few, or the picture can't say how many are selected. */
function limitOf(p: Picture | undefined, isComing: boolean, sel: TraceSelected | null): number {
  if (p === undefined) return sel === null || isComing ? LISTED : MOST;
  const n = sel === null ? p.grid.total : countOf(p.grid, sel);
  // Of a part there may be more.
  if (n === null || (sel !== null && p.isCut && n <= MOST_LISTED)) return MOST;
  // A few more: some may have come since they were counted.
  return n > LISTED && n <= (sel === null ? ALL : MOST_LISTED) ? n + MORE : LISTED;
}

function useListed(
  s: FindScope,
  r: Reading,
  t: GridTime | null,
  sel: TraceSelected | null,
  p: Picture | undefined,
  /** The picture of this query isn't there yet. */
  isComing: boolean,
) {
  const query = searchText(r, sel);
  const limit = limitOf(p, isComing, sel);
  // The time that was asked for, or that of the cells: the picture may begin and end a little beyond the former.
  const { from, to } = sel ?? s;
  const read = useQuery({
    ...FRESH,
    queryKey: ['traceList', s.tenant, query, from, to, limit, s.from, s.to, s.epoch],
    enabled: uncounted(r) === null && t !== null,
    queryFn: async ({ signal }): Promise<Listed> => {
      const a = await ask(s, 'traces', signal, (api) =>
        api.range(s.tenant, { query, from, to, width_px: 1, limit }, signal),
      );
      if (a.kind === 'series') throw new NumbersOnly();
      const { truncated: isCut, warnings: notes } = a.completeness;
      return { traces: a.traces, isCut, among: null, notes };
    },
  });
  const of = { id: idOf(sel === null ? s.range : [from, to], query), from, to };
  return { read, of, last: useLast(read, of) };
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
  const read = useQuery({
    ...FRESH,
    queryKey: ['traceGroups', ...key],
    enabled: can,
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
  const of = { id: idOf(s.range, query, name), from: s.from, to: s.to };
  const last = useLast(read, of);

  const now = read.data;
  const readBefore = useQuery({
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
  const before = useLast(readBefore, { ...of, id: idOf(of.id, now?.query) });
  // Only what belongs to the rows that show is compared with them, be they old themselves.
  const isTheirs = last !== null && before?.of.id === idOf(last.of.id, last.data?.query);
  return { read, of, last, before: isTheirs ? before : null, name };
}

/** How a read stands, for its own part of the page. */
export interface ReadState {
  /** Nothing has come yet. */
  readonly isReading: boolean;
  readonly error: unknown;
  readonly retry: () => void;
  /** What shows is of another query, time or selection. */
  readonly isOld: boolean;
  /** What it is of. */
  readonly of: Asked;
}

function stateOf<T>(a: {
  readonly read: {
    readonly isPending: boolean;
    readonly errorUpdateCount: number;
    readonly refetch: () => unknown;
  };
  readonly of: Asked;
  readonly last: Last<T> | null;
}): ReadState {
  const { read, last } = a;
  const isOther = last !== null && last.of.id !== a.of.id;
  // Somebody asked once more: a refresh is another read, which has no failure of its own yet.
  const isAgain = read.isPending && read.errorUpdateCount > 0;
  const hasFailed = last !== null && last.data === undefined;
  return {
    isReading: last === null || (hasFailed && (isOther || isAgain)),
    error: hasFailed && !isOther && !isAgain ? last.error : null,
    retry: () => void read.refetch(),
    isOld: isOther && !hasFailed,
    of: last?.of ?? a.of,
  };
}

/** What we noted ourselves in the time of the page. Each has a time of its own, so none is ever at the wrong place. */
function useEvents(s: FindScope) {
  const read = useQuery({
    queryKey: ['traceEvents', s.tenant, s.from, s.to, s.epoch],
    staleTime: Infinity,
    gcTime: 60_000,
    retry: false,
    queryFn: ({ signal }) =>
      s.api.listAnnotations(s.tenant, { fromMs: s.from, toMs: s.to }, signal),
  });
  return useLast(read, { id: s.range, from: s.from, to: s.to });
}
const NO_EVENTS: readonly Annotation[] = Object.freeze([]);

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
  const pictureState = stateOf(picture);
  const p = picture.last?.data;
  const list = useListed(
    s,
    r,
    time,
    sel,
    pictureState.isOld ? undefined : p,
    pictureState.isOld || pictureState.isReading,
  );
  const groups = useGroups(s, r, by, !isLong);
  const { before } = groups;
  const events = useEvents(s);

  const isCounted = uncounted(r) === null;
  const own = list.last?.data;
  const listed = useMemo<Listed | null>(() => {
    if (isCounted) return own ?? null;
    const sampled = p?.traces ?? null;
    if (sampled === null || p === undefined) return null;
    const some = sampled.filter(
      (t) =>
        sel === null ||
        (startOf(t) >= sel.from &&
          startOf(t) < sel.to &&
          t.duration_ns > sel.min &&
          t.duration_ns <= sel.max),
    );
    return { traces: some, isCut: p.isCut, among: sampled.length, notes: p.notes };
  }, [isCounted, own, p, sel]);

  const listState = isCounted ? stateOf(list) : pictureState;

  const g = groups.last?.data;
  const groupsState = stateOf(groups);
  // Rows by another attribute would stand under the name of this one.
  const isShown = g?.by === groups.name;
  return {
    picture: p ?? null,
    pictureState,
    listed,
    // A picture that was counted has no traces to show meanwhile.
    listState:
      listed === null
        ? { ...listState, isReading: listState.error === null, isOld: false }
        : listState,
    groups: isShown ? g : null,
    groupsState: isShown
      ? groupsState
      : { ...groupsState, isReading: groupsState.error === null, isOld: false },
    before: before?.data ?? null,
    // A part of that day would look like growth; values that were left out don't make the others wrong.
    beforeIs:
      before === null
        ? ('reading' as const)
        : before.data === undefined || before.data.stopped
          ? ('failed' as const)
          : before.data.rows.length === 0
            ? ('none' as const)
            : ('there' as const),
    isLong,
    events: events?.data?.items ?? NO_EVENTS,
    eventsFailed: events !== null && events.data === undefined,
  };
}
export type Found = ReturnType<typeof useFind>;

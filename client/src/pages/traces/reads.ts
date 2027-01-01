/** What the pages that find, list and draw traces read alike, each behind a gate of its page: what tells steps apart, and which attributes there are. */
import { queryOptions } from '@tanstack/react-query';
import type { Api } from '../../api/Api';
import { isApiError } from '../../api/types';
import type { TracesApi } from '../../api/traces';
import { whenFree } from '../../data/whenFree';
import type { ReadGate } from '../../explore/query/readGate';

export interface ReadScope {
  readonly api: Api;
  readonly gate: ReadGate;
  readonly tenant: string;
  /** The range as written. */
  readonly range: string;
  readonly from: number;
  readonly to: number;
}

/** What is asked for first starts first. */
const RANK = {
  picture: 0,
  traces: 0,
  calls: 0,
  tags: 1,
  splits: 1,
  groups: 2,
  values: 0,
  counts: 1,
  before: 4,
};

/** Waits for a place on the page and for one at the server. */
export function ask<T>(
  s: ReadScope,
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

const AGAIN_MS = 1_000;
/** `read`, and once more after a moment if the source failed: not if it was refused or too slow, which the next one would be, too. */
export async function onceMore<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (e) {
    if (!isApiError(e, 'unavailable')) throw e;
  }
  await new Promise((done) => {
    const timer = setTimeout(done, AGAIN_MS);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        done(null);
      },
      { once: true },
    );
  });
  signal.throwIfAborted();
  return read();
}

/** Attributes and values change seldom. */
const KEEP_MS = 5 * 60_000;
export const KEPT = { staleTime: KEEP_MS, gcTime: KEEP_MS, retry: false } as const;

export const tagsQuery = (s: ReadScope) =>
  queryOptions({
    ...KEPT,
    queryKey: ['traceTags', s.tenant],
    queryFn: ({ signal }) => ask(s, 'tags', signal, (t) => t.tags(s.tenant, undefined, signal)),
  });

/** What tells the steps of these traces apart; `traces`: a first choice from so many, which a page waits for. */
export const splitsQuery = (s: ReadScope, query: string, traces?: number) =>
  queryOptions({
    ...KEPT,
    queryKey: ['traceSplits', s.tenant, s.range, query, ...(traces === undefined ? [] : [traces])],
    queryFn: ({ signal }) => {
      const read = () =>
        ask(s, 'splits', signal, (t) =>
          t.splits(
            s.tenant,
            { query, from: s.from, to: s.to, ...(traces === undefined ? {} : { traces }) },
            signal,
          ),
        );
      return traces === undefined ? read() : onceMore(signal, read);
    },
  });

/**
 * The numbers beside the rows in sight (SRF-091): twelve at a time and one read after the other, since each costs the source
 * one of its own. A number that it is too slow for stays away.
 */
import { useQueries } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ListCount, ListedValue } from '../../api/lists';
import { useVisible } from './rest';
import { askList, KEEP, keyOf, type ListAsk, type ListScope } from './useList';

/** The most that the server counts of one request. */
const BATCH = 12;
/** A list that is scrolled by asks for nothing on its way. */
const STILL_MS = 120;
/** What wasn't read in time is asked for again after this, so often. */
const AGAIN_MS = 2_000;
const ROUNDS = 3;
/** After one that failed they are asked for again, without a word from anybody. */
const PAUSE_MS = 15_000;

export interface Numbers {
  /** null: nobody can say. */
  readonly of: ReadonlyMap<string, ListCount | null>;
  /** What couldn't be read, asked again. */
  readonly retry: () => void;
  readonly failed: boolean;
}
/** The server takes up to 256 bytes. */
const canAsk = (n: string) => n !== '' && new TextEncoder().encode(n).length <= 256;
const NONE: Numbers['of'] = new Map();

interface State {
  readonly about: string;
  readonly of: Numbers['of'];
  readonly round: number;
  readonly failed: boolean;
}

/** Of `wanted`: of labels their values, of the values of a label the metrics that have them. */
export function useNumbers(s: ListScope, ask: ListAsk, wanted: readonly string[]): Numbers {
  const visible = useVisible();
  const about = keyOf(s, 'numbers', ask).join('|');
  const [state, setState] = useState<State>({ about, of: NONE, round: 0, failed: false });
  const now = state.about === about ? state : { about, of: NONE, round: 0, failed: false };
  const latest = useRef({ s, ask });
  useEffect(() => {
    latest.current = { s, ask };
  });
  const next = visible && !now.failed ? wanted.filter((n) => !now.of.has(n) && canAsk(n)) : [];
  const batch = next.length === 0 ? '' : JSON.stringify(next.slice(0, BATCH));
  const { round } = now;
  useEffect(() => {
    if (batch === '') return undefined;
    const only = JSON.parse(batch) as readonly string[];
    const stop = new AbortController();
    const set = (f: (old: State) => State) => {
      if (stop.signal.aborted) return;
      setState((old) =>
        f(old.about === about ? old : { about, of: NONE, round: 0, failed: false }),
      );
    };
    const t = setTimeout(
      () => {
        const { s: scope, ask: of } = latest.current;
        scope.queryClient
          .query({
            ...KEEP,
            ...(round > 0 ? { staleTime: 0 } : {}),
            queryKey: keyOf(scope, 'numbers', of, batch),
            queryFn: () => askList(scope, of, { only }, stop.signal),
          })
          .then(
            (page) => {
              const got = new Map<string, ListCount | null>();
              for (const x of page.items) {
                const n = 'name' in x ? x.values : x.count;
                if (n !== undefined) got.set('name' in x ? x.name : x.value, n);
              }
              // Those that had no turn are asked for again, but not for ever.
              const isLater = page.reason === 'reading' && (got.size > 0 || round < ROUNDS);
              if (!isLater) for (const n of only) if (!got.has(n)) got.set(n, null);
              set((old) => ({
                ...old,
                of: new Map([...old.of, ...got]),
                round: got.size > 0 ? 0 : round + 1,
              }));
            },
            () => {
              set((old) => ({ ...old, failed: true }));
            },
          );
      },
      round > 0 ? AGAIN_MS : STILL_MS,
    );
    return () => {
      clearTimeout(t);
      stop.abort();
    };
  }, [batch, about, round]);
  const retry = useCallback(() => {
    setState((old) => ({ ...old, failed: false }));
  }, []);
  const { of, failed } = now;
  const isWanted = visible && failed && wanted.some((n) => !of.has(n));
  useEffect(() => {
    if (!isWanted) return undefined;
    const t = setTimeout(retry, PAUSE_MS);
    return () => {
      clearTimeout(t);
    };
  }, [isWanted, retry]);
  return useMemo(() => ({ of, failed, retry }), [of, failed, retry]);
}

/** The first values of some labels, as they are known by now: no read is made for them. */
export function useExamples(
  s: ListScope,
  ask: ListAsk,
  labels: readonly string[],
  limit: number,
): ReadonlyMap<string, readonly ListedValue[]> {
  const visible = useVisible();
  return useQueries({
    queries: labels.map((of) => {
      const mine = { ...ask, kind: 'values', of } as const;
      return {
        ...KEEP,
        queryKey: keyOf(s, 'examples', mine, limit),
        enabled: visible,
        queryFn: ({ signal }: { readonly signal: AbortSignal }) =>
          askList(s, mine, { limit, wait: false }, signal),
      };
    }),
    combine: useCallback(
      (all: readonly { readonly data: { readonly items: readonly ListedValue[] } | undefined }[]) =>
        new Map(
          labels.flatMap((l, i) => {
            const items = all[i]?.data?.items;
            return items === undefined ? [] : [[l, items] as const];
          }),
        ),
      [labels],
    ),
  });
}

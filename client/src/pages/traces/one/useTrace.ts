/** One trace, read once for as long as the page shows it; again when it is asked for. */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useApi } from '../../../app/providers';
import type { TraceAttribute } from '../../../api/traces';
import { TraceStore, type TraceRead } from '../../../traces/read/store';

export interface UsedTrace {
  readonly read: TraceRead;
  /** Null until the page stands. */
  readonly store: TraceStore | null;
}

const NEVER = new TraceStore();

/**
 * For one trace as long as the component lives. `run`: another one reads it again. The picture of the last run stays until the new one has one. `at` is only a hint for
 * the source: another one reads nothing anew.
 */
export function useTrace(
  tenant: string,
  id: string,
  at: number | null,
  run: number,
  asked: TraceAttribute | null,
  liked: TraceAttribute | null,
): UsedTrace {
  const api = useApi();
  const [store, setStore] = useState<TraceStore | null>(null);
  const hint = useRef(at);
  const by = useRef({ asked, liked });
  useEffect(() => {
    hint.current = at;
    by.current = { asked, liked };
  });
  useEffect(() => {
    const own = new TraceStore();
    own.start(() => api.traces(), { tenant, id, at: hint.current });
    own.split(by.current.asked, by.current.liked);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the store lives as long as this effect
    setStore(own);
    return () => {
      own.end();
    };
  }, [api, tenant, id, run]);
  const now = useSyncExternalStore((store ?? NEVER).subscribe, (store ?? NEVER).get);
  const [last, setLast] = useState<TraceRead | null>(null);
  if (now.facts !== null && last !== now) setLast(now);
  const read = useMemo(
    () =>
      now.facts !== null || last === null ? now : { ...last, phase: now.phase, error: now.error },
    [now, last],
  );
  return { read, store };
}

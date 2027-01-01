/** One trace, read once for as long as the page shows it; again when it is asked for. */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useApi } from '../../../app/providers';
import type { TraceSplit } from '../../../traces/read/protocol';
import { splitText } from './liked';
import { TraceStore, type TraceRead } from '../../../traces/read/store';

export interface UsedTrace {
  readonly read: TraceRead;
  /** Null until the page stands. */
  readonly store: TraceStore | null;
}

const NEVER = new TraceStore();

/**
 * For one trace as long as the component lives. `run`: another one reads it again. The last one that has a picture stays,
 * with its worker, until the new one has one: if that fails, all that could be asked before still can. `at` is only a hint
 * for the source: another one reads nothing anew.
 */
export function useTrace(
  tenant: string,
  id: string,
  at: number | null,
  run: number,
  asked: TraceSplit | null,
  liked: TraceSplit | null,
): UsedTrace {
  const api = useApi();
  /** The one that was begun last, and the last one that has a picture. */
  const [next, setNext] = useState<TraceStore | null>(null);
  const [shown, setShown] = useState<TraceStore | null>(null);
  const kept = useRef<TraceStore | null>(null);
  const hint = useRef(at);
  const by = useRef({ asked, liked });
  useEffect(() => {
    hint.current = at;
    by.current = { asked, liked };
  });
  useEffect(() => {
    const own = new TraceStore();
    const first = by.current;
    const off = own.subscribe(() => {
      const { facts, phase } = own.get();
      if (facts === null) {
        // It has nothing to show, and the one before still answers.
        if (phase !== 'reading' && kept.current !== null) own.end();
        return;
      }
      off();
      kept.current?.end();
      kept.current = own;
      setShown(own);
      // What the lanes are may have been changed while this one was read.
      const now = by.current;
      const text = (a: TraceSplit | null): string => (a === null ? '' : splitText(a));
      if (text(now.asked) !== text(first.asked)) own.split(now.asked, now.liked);
    });
    own.start(() => api.traces(), { tenant, id, at: hint.current });
    own.split(first.asked, first.liked);

    setNext(own);
    return () => {
      if (kept.current === own) own.stop();
      else own.end();
    };
  }, [api, tenant, id, run]);
  useEffect(
    () => () => {
      kept.current?.end();
      kept.current = null;
    },
    [],
  );
  const now = useSyncExternalStore((next ?? NEVER).subscribe, (next ?? NEVER).get);
  const last = useSyncExternalStore((shown ?? NEVER).subscribe, (shown ?? NEVER).get);
  const read = useMemo(
    () =>
      shown === null || shown === next ? now : { ...last, phase: now.phase, error: now.error },
    [shown, next, now, last],
  );
  return { read, store: shown ?? next };
}

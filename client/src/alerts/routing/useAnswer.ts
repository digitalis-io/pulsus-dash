/**
 * An answer about one version of the policy (#764 §4.2): asked a moment after its question settles,
 * an earlier request aborted. An answer for another version is never given out: the policy is read
 * again (`renew`) and the question asked once more; a second such answer is a failure to retry. The
 * last answer that fitted stays, with `busy`, while the next one is on its way; a failure drops it,
 * unless it answered this very question.
 * It is asked again when the user comes back to the page: rules and contact points change elsewhere.
 */
import { focusManager } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { isApiError } from '../../api/types';

export interface Answer<T> {
  readonly data: T | null;
  readonly busy: boolean;
  /** The refusal or failure; `'version'` after two answers for other versions. */
  readonly error: unknown;
  readonly retry: () => void;
}

export function useAnswer<T extends { readonly version: number }>(
  /** The whole question; null asks nothing. */
  key: string | null,
  version: number,
  ask: (signal: AbortSignal) => Promise<T>,
  renew: () => Promise<void>,
): Answer<T> {
  const [got, setGot] = useState<{ id: string; of: string; data: T | null; error: unknown }>({
    id: '',
    of: '',
    data: null,
    error: null,
  });
  const [turn, setTurn] = useState(0);
  const asked = useRef({ key, version, misses: 0 });
  const askNow = useEffectEvent(ask);
  const renewNow = useEffectEvent(renew);
  const id = JSON.stringify([version, turn, key]);
  useEffect(() => {
    if (key === null) return undefined;
    // Another version is the same question on a newer policy: its misses still count.
    const a = asked.current;
    if (a.key !== key && a.version === version) a.misses = 0;
    Object.assign(a, { key, version });
    const stop = new AbortController();
    const live = (): boolean => !stop.signal.aborted;
    const once = async (): Promise<void> => {
      let next: { data: T | null; error: unknown };
      try {
        const data = await askNow(stop.signal);
        if (!live()) return;
        if (data.version !== version && (a.misses += 1) < 2) {
          await renewNow();
          if (live()) setTurn((n) => n + 1);
          return;
        }
        next = data.version === version ? { data, error: null } : { data: null, error: 'version' };
        a.misses = 0;
      } catch (error) {
        next = { data: null, error };
      }
      if (!live()) return;
      const of = JSON.stringify([version, key]);
      const { data, error } = next;
      // Asked again and not answered, what was said before still stands; refused, it does not.
      const stays = data === null && !isApiError(error, 'invalid');
      setGot((g) => ({ id, of, error, data: stays && g.of === of ? g.data : data }));
    };
    const timer = window.setTimeout(() => void once(), 300);
    return () => {
      window.clearTimeout(timer);
      stop.abort();
    };
  }, [id, key, version]);
  useEffect(
    () =>
      focusManager.subscribe((on) => {
        if (on) setTurn((n) => n + 1);
      }),
    [],
  );
  const fresh = got.id === id;
  return {
    data: key === null ? null : got.data,
    busy: key !== null && !fresh,
    error: fresh && key !== null ? got.error : null,
    retry: () => {
      setTurn(turn + 1);
    },
  };
}

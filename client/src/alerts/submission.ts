/**
 * A create or save whose answer may be lost (#527 §3.5; review r1 #3, r2 #1, #3, #4). `submit`
 * freezes the body and a fresh Idempotency-Key; while the answer is not known the body cannot
 * change. A lost answer (network, 5xx, abort) is `pending`: `retry` resends the same body and key,
 * but only while both clocks agree the first send was under 23 hours ago (the server keeps a key
 * 24 hours, less a 1 hour margin); otherwise the outcome is `unresolved` and nothing is sent.
 *
 * | Answer | First attempt | Retry |
 * |---|---|---|
 * | 201, or a replay | done | done |
 * | 403 `idempotency_replay_forbidden` | savedHidden | savedHidden |
 * | any other 4xx | idle, with `error` (answered, so not created) | unresolved |
 * | network, 5xx, abort | pending | pending |
 *
 * A retry's 4xx never proves the first attempt was not created. Held in memory only: a reload
 * forgets a pending submission.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { isApiError, ReplayForbiddenError, type ApiErrorKind } from '../api/types';
import { newCreateKey } from './createKey';

const HOUR = 3_600_000;
/** How long after the first send a retry may still be sent. */
export const RETRY_WINDOW_MS = 23 * HOUR;
/** The most the monotonic and wall clocks may disagree on the time since the first send. */
export const CLOCK_MARGIN_MS = HOUR;
/** How often a pending submission checks whether its window has closed. */
const CHECK_MS = 60_000;

export type Submission<T> =
  | { readonly phase: 'idle' }
  | {
      readonly phase: 'sending' | 'retrying' | 'pending' | 'unresolved';
      readonly key: string;
      readonly body: T;
      readonly sentMono: number;
      readonly sentWall: number;
    }
  | { readonly phase: 'done'; readonly result: unknown }
  /** Replayed, but the stored rule cannot be read: no result, nothing to fill a cache with. */
  | { readonly phase: 'savedHidden' };

export interface Clocks {
  /** A monotonic clock (ms). */
  mono(): number;
  /** The wall clock (ms since the epoch). */
  wall(): number;
}

const DEFAULT_CLOCKS: Clocks = { mono: () => performance.now(), wall: () => Date.now() };

/** The kinds of an answered 4xx: the server read the request and refused it. */
const ANSWERED: ReadonlySet<ApiErrorKind> = new Set<ApiErrorKind>([
  'invalid',
  'forbidden',
  'scopeDenied',
  'notFound',
  'conflict',
  'busy',
  'unauthorised',
]);

type Held<T> = Extract<Submission<T>, { key: string }>;

/** Whether a retry of `s` may still be sent now (§3.5). */
export function withinWindow(s: { sentMono: number; sentWall: number }, c: Clocks): boolean {
  const m = c.mono() - s.sentMono;
  const w = c.wall() - s.sentWall;
  return w >= 0 && m < RETRY_WINDOW_MS && w < RETRY_WINDOW_MS && Math.abs(m - w) <= CLOCK_MARGIN_MS;
}

export interface SubmissionHandle<T> {
  readonly state: Submission<T>;
  /** The refusal of the last first attempt (back to `idle`); null otherwise. */
  readonly error: unknown;
  submit(body: T): void;
  retry(): void;
  giveUp(): void;
  discard(): void;
}

export function useSubmission<T, R>(
  send: (body: T, key: string) => Promise<R>,
  clocks: Clocks = DEFAULT_CLOCKS,
): SubmissionHandle<T> {
  const [state, setState] = useState<Submission<T>>({ phase: 'idle' });
  const [error, setError] = useState<unknown>(null);
  const ref = useRef(state);
  const sendRef = useRef(send);
  const clockRef = useRef(clocks);
  useEffect(() => {
    sendRef.current = send;
    clockRef.current = clocks;
  });
  // Each attempt's answer applies only while it is the latest attempt and this hook is mounted.
  const attempt = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const set = useCallback((s: Submission<T>) => {
    ref.current = s;
    setState(s);
  }, []);

  const run = useCallback(
    (held: Held<T>, retrying: boolean) => {
      const n = ++attempt.current;
      set({ ...held, phase: retrying ? 'retrying' : 'sending' });
      sendRef.current(held.body, held.key).then(
        (result) => {
          if (!alive.current || n !== attempt.current) return;
          set({ phase: 'done', result });
        },
        (e: unknown) => {
          if (!alive.current || n !== attempt.current) return;
          if (e instanceof ReplayForbiddenError) {
            set({ phase: 'savedHidden' });
          } else if (isApiError(e) && ANSWERED.has(e.kind)) {
            if (retrying) {
              set({ ...held, phase: 'unresolved' });
            } else {
              setError(e);
              set({ phase: 'idle' });
            }
          } else {
            set({ ...held, phase: 'pending' });
          }
        },
      );
    },
    [set],
  );

  const submit = useCallback(
    (body: T) => {
      if (ref.current.phase !== 'idle') return;
      setError(null);
      const c = clockRef.current;
      run(
        { phase: 'sending', key: newCreateKey(), body, sentMono: c.mono(), sentWall: c.wall() },
        false,
      );
    },
    [run],
  );

  const retry = useCallback(() => {
    const s = ref.current;
    if (s.phase !== 'pending') return;
    if (!withinWindow(s, clockRef.current)) {
      set({ ...s, phase: 'unresolved' });
      return;
    }
    run(s, true);
  }, [run, set]);

  const giveUp = useCallback(() => {
    const s = ref.current;
    if (s.phase === 'pending') set({ ...s, phase: 'unresolved' });
  }, [set]);

  const discard = useCallback(() => {
    if (ref.current.phase !== 'unresolved') return;
    attempt.current += 1;
    setError(null);
    set({ phase: 'idle' });
  }, [set]);

  // A pending submission becomes unresolved once its window closes, retried or not.
  const pending = state.phase === 'pending';
  useEffect(() => {
    if (!pending) return undefined;
    const id = setInterval(() => {
      const s = ref.current;
      if (s.phase === 'pending' && !withinWindow(s, clockRef.current)) {
        set({ ...s, phase: 'unresolved' });
      }
    }, CHECK_MS);
    return () => {
      clearInterval(id);
    };
  }, [pending, set]);

  return { state, error, submit, retry, giveUp, discard };
}

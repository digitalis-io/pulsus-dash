import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, ForbiddenError, ReplayForbiddenError } from '../api/types';
import { CLOCK_MARGIN_MS, RETRY_WINDOW_MS, useSubmission } from './submission';

const HOUR = 3_600_000;

afterEach(() => {
  vi.useRealTimers();
});

/** A send whose answers are scripted: each call takes the next (a value resolves, an Error rejects). */
function scripted(...answers: unknown[]) {
  const calls: [string, string][] = [];
  const send = vi.fn((body: string, key: string) => {
    calls.push([body, key]);
    const a = answers.shift();
    return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
  });
  return { send, calls };
}

function harness(send: (b: string, k: string) => Promise<unknown>) {
  const clock = { mono: 1_000, wall: Date.UTC(2026, 11, 9, 9) };
  const clocks = { mono: () => clock.mono, wall: () => clock.wall };
  const h = renderHook(() => useSubmission(send, clocks));
  const settle = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  return { h, clock, settle };
}

const lost = () => new TypeError('Failed to fetch');

describe('useSubmission (#527 §3.5)', () => {
  it('the window constants', () => {
    expect(RETRY_WINDOW_MS).toBe(23 * HOUR);
    expect(CLOCK_MARGIN_MS).toBe(HOUR);
  });

  it('(a) a lost answer holds body and key; submit is ignored; 503 stays pending; then done', async () => {
    const { send, calls } = scripted(lost(), new ApiError('unavailable', '503'), { uid: 'r1' });
    const { h, settle } = harness(send);
    act(() => {
      h.result.current.submit('mine');
    });
    expect(h.result.current.state.phase).toBe('sending');
    await settle();
    expect(h.result.current.state.phase).toBe('pending');
    act(() => {
      h.result.current.submit('other');
    });
    expect(send).toHaveBeenCalledTimes(1);
    act(() => {
      h.result.current.retry();
    });
    expect(h.result.current.state.phase).toBe('retrying');
    await settle();
    expect(h.result.current.state.phase).toBe('pending');
    act(() => {
      h.result.current.retry();
    });
    await settle();
    expect(h.result.current.state).toEqual({ phase: 'done', result: { uid: 'r1' } });
    expect(calls).toHaveLength(3);
    expect(calls.every(([b, k]) => b === 'mine' && k === calls[0]?.[1])).toBe(true);
    expect(calls[0]?.[1]).toMatch(/^[0-9a-f]{32}$/);
  });

  it('(b) an answered 400 is idle with its error; the next submit takes a new key', async () => {
    const invalid = new ApiError('invalid', 'bad', {
      fields: [{ pointer: '/title', messageKey: 'rule.title.invalid' }],
    });
    const { send, calls } = scripted(invalid, { uid: 'r1' });
    const { h, settle } = harness(send);
    act(() => {
      h.result.current.submit('mine');
    });
    await settle();
    expect(h.result.current.state).toEqual({ phase: 'idle' });
    expect(h.result.current.error).toBe(invalid);
    act(() => {
      h.result.current.submit('fixed');
    });
    expect(h.result.current.error).toBeNull();
    await settle();
    expect(h.result.current.state.phase).toBe('done');
    expect(calls[1]?.[1]).not.toBe(calls[0]?.[1]);
  });

  it('(c) a retry refused 403 (permission revoked) is unresolved, never idle', async () => {
    const { send } = scripted(lost(), new ForbiddenError('alert.rule.write', {}));
    const { h, settle } = harness(send);
    act(() => {
      h.result.current.submit('mine');
    });
    await settle();
    act(() => {
      h.result.current.retry();
    });
    await settle();
    expect(h.result.current.state.phase).toBe('unresolved');
  });

  it('(d) a retry answered 422 is unresolved', async () => {
    const { send } = scripted(
      lost(),
      new ApiError('conflict', 'reused', {
        detail: { hint: { reason: 'idempotency_key_reused' } },
      }),
    );
    const { h, settle } = harness(send);
    act(() => {
      h.result.current.submit('mine');
    });
    await settle();
    act(() => {
      h.result.current.retry();
    });
    await settle();
    expect(h.result.current.state.phase).toBe('unresolved');
  });

  it('(e) 23 h later on both clocks: unresolved, nothing sent', async () => {
    const { send } = scripted(lost(), { uid: 'r1' });
    const { h, clock, settle } = harness(send);
    act(() => {
      h.result.current.submit('mine');
    });
    await settle();
    clock.mono += RETRY_WINDOW_MS;
    clock.wall += RETRY_WINDOW_MS;
    act(() => {
      h.result.current.retry();
    });
    expect(h.result.current.state.phase).toBe('unresolved');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('(g) the wall clock set back: unresolved, nothing sent', async () => {
    const { send } = scripted(lost(), { uid: 'r1' });
    const { h, clock, settle } = harness(send);
    act(() => {
      h.result.current.submit('mine');
    });
    await settle();
    clock.wall -= HOUR;
    act(() => {
      h.result.current.retry();
    });
    expect(h.result.current.state.phase).toBe('unresolved');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('(g) the monotonic clock 24 h on: unresolved, nothing sent', async () => {
    const { send } = scripted(lost(), { uid: 'r1' });
    const { h, clock, settle } = harness(send);
    act(() => {
      h.result.current.submit('mine');
    });
    await settle();
    clock.mono += 24 * HOUR;
    act(() => {
      h.result.current.retry();
    });
    expect(h.result.current.state.phase).toBe('unresolved');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('(h) the monotonic clock paused while the wall clock moves 24 h: unresolved', async () => {
    const { send } = scripted(lost(), { uid: 'r1' });
    const { h, clock, settle } = harness(send);
    act(() => {
      h.result.current.submit('mine');
    });
    await settle();
    clock.wall += 24 * HOUR;
    act(() => {
      h.result.current.retry();
    });
    expect(h.result.current.state.phase).toBe('unresolved');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('(i) both clocks 1 h on: the retry is sent', async () => {
    const { send } = scripted(lost(), { uid: 'r1' });
    const { h, clock, settle } = harness(send);
    act(() => {
      h.result.current.submit('mine');
    });
    await settle();
    clock.mono += HOUR;
    clock.wall += HOUR;
    act(() => {
      h.result.current.retry();
    });
    await settle();
    expect(send).toHaveBeenCalledTimes(2);
    expect(h.result.current.state.phase).toBe('done');
  });

  it('(f) a retry answered replay-forbidden is savedHidden, with no result', async () => {
    const { send } = scripted(lost(), new ReplayForbiddenError());
    const { h, settle } = harness(send);
    act(() => {
      h.result.current.submit('mine');
    });
    await settle();
    act(() => {
      h.result.current.retry();
    });
    await settle();
    expect(h.result.current.state).toEqual({ phase: 'savedHidden' });
  });

  it('the timer moves a stale pending to unresolved; Stop retrying; discard forgets the key', async () => {
    vi.useFakeTimers();
    const { send, calls } = scripted(lost(), lost(), { uid: 'r1' });
    const { h, clock, settle } = harness(send);
    act(() => {
      h.result.current.submit('mine');
    });
    await settle();
    clock.mono += RETRY_WINDOW_MS;
    clock.wall += RETRY_WINDOW_MS;
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(h.result.current.state.phase).toBe('unresolved');
    act(() => {
      h.result.current.submit('again');
    });
    expect(send).toHaveBeenCalledTimes(1);
    act(() => {
      h.result.current.discard();
    });
    expect(h.result.current.state).toEqual({ phase: 'idle' });
    act(() => {
      h.result.current.submit('again');
    });
    await settle();
    expect(h.result.current.state.phase).toBe('pending');
    act(() => {
      h.result.current.giveUp();
    });
    expect(h.result.current.state.phase).toBe('unresolved');
    expect(calls[1]?.[1]).not.toBe(calls[0]?.[1]);
  });
});

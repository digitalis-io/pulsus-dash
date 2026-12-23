/** unit:busy-retry (#813): the one bounded retry of a refused query (429 `busy`). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/types';
import { whenFree } from './whenFree';

const busy = (retryAfter?: string) =>
  new ApiError(
    'busy',
    'too many queries',
    retryAfter === undefined ? {} : { detail: { hint: { retryAfter } } },
  );
const always = () => true;

describe('unit:busy-retry (whenFree)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('asks again after 0.5, 1 and 2 s, then gives up with the refusal', async () => {
    const send = vi.fn(() => Promise.reject(busy()));
    const p = whenFree(new AbortController().signal, always, send);
    const failed = expect(p).rejects.toMatchObject({ kind: 'busy' });
    for (const [i, wait] of [500, 1_000, 2_000].entries()) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(send).toHaveBeenCalledTimes(i + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(send).toHaveBeenCalledTimes(i + 2);
    }
    await failed;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledTimes(4);
  });

  it('waits as long as the server asks, at most five seconds, and a fifth more at most', async () => {
    for (const [after, random, wait] of [
      ['3', 0, 3_000],
      ['60', 0, 5_000],
      ['x', 0, 500],
      ['1', 0.5, 1_100],
    ] as const) {
      vi.mocked(Math.random).mockReturnValue(random);
      const send = vi.fn(() => Promise.resolve(7)).mockRejectedValueOnce(busy(after));
      const p = whenFree(new AbortController().signal, always, send);
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(send).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await p).toBe(7);
      expect(send).toHaveBeenCalledTimes(2);
    }
  });

  it('another error is never sent again', async () => {
    const send = vi.fn(() => Promise.reject(new ApiError('timeout', 'slow')));
    await expect(whenFree(new AbortController().signal, always, send)).rejects.toMatchObject({
      kind: 'timeout',
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('what is off screen at the refusal, or after the wait, is not asked for again', async () => {
    for (const shown of [[false], [true, false]]) {
      const send = vi.fn(() => Promise.reject(busy()));
      const p = whenFree(new AbortController().signal, () => shown.shift() ?? false, send);
      const failed = expect(p).rejects.toMatchObject({ kind: 'busy' });
      await vi.advanceTimersByTimeAsync(10_000);
      await failed;
      expect(send).toHaveBeenCalledTimes(1);
    }
  });

  it('the wait ends soon after what it serves left the screen', async () => {
    let shown = true;
    const send = vi.fn(() => Promise.reject(busy('5')));
    const ended = vi.fn();
    whenFree(new AbortController().signal, () => shown, send).catch(ended);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ended).not.toHaveBeenCalled();
    shown = false;
    await vi.advanceTimersByTimeAsync(200);
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ kind: 'busy' }));
    expect(vi.getTimerCount()).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a cancel ends the wait at once', async () => {
    const ctrl = new AbortController();
    const send = vi.fn(() => Promise.reject(busy()));
    const p = whenFree(ctrl.signal, always, send);
    const failed = expect(p).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(100);
    ctrl.abort();
    await failed;
    expect(vi.getTimerCount()).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

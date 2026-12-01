/** The client's bound on one request (refresh churn). */
import { afterEach, describe, expect, it } from 'vitest';
import { isApiError } from '../api/types';
import { requestTimeout, withTimeout } from './requestTimeout';

afterEach(() => {
  requestTimeout.ms = 60_000;
});

describe('withTimeout', () => {
  it('a request that never settles rejects with timeout and is aborted', async () => {
    let seen: AbortSignal | null = null;
    const p = withTimeout(
      undefined,
      (s) => {
        seen = s;
        return new Promise<number>(() => undefined);
      },
      20,
    );
    const e: unknown = await p.catch((x: unknown) => x);
    expect(isApiError(e, 'timeout')).toBe(true);
    expect((seen as AbortSignal | null)?.aborted).toBe(true);
  });

  it('an answer in time passes; the caller abort passes on', async () => {
    expect(await withTimeout(undefined, () => Promise.resolve(3), 50)).toBe(3);
    const c = new AbortController();
    let seen: AbortSignal | null = null;
    const p = withTimeout(c.signal, (s) => {
      seen = s;
      return new Promise<number>((_r, rej) => {
        s.addEventListener('abort', () => {
          rej(new DOMException('aborted', 'AbortError'));
        });
      });
    });
    c.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect((seen as AbortSignal | null)?.aborted).toBe(true);
  });
});

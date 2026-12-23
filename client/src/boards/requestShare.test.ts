/** One fetch per identical board request in a refresh epoch (refresh churn, fix 4). */
import { describe, expect, it, vi } from 'vitest';
import { createRequestShare } from './requestShare';

function deferred<T>() {
  let resolve: (v: T) => void = () => undefined;
  let reject: (e: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('requestShare', () => {
  it('each caller hears that the fetch waits to be sent again, one that joins the wait too', async () => {
    const share = createRequestShare();
    const d = deferred<number>();
    let waits: (on: boolean) => void = () => undefined;
    const start = (_s: AbortSignal, _shown: () => boolean, tell: (on: boolean) => void) => {
      waits = tell;
      return d.promise;
    };
    const heard: string[] = [];
    const call = (n: string) =>
      share.run('k', new AbortController().signal, start, undefined, (on) => {
        heard.push(`${n}:${String(on)}`);
      });
    const a = call('a');
    waits(true);
    const b = call('b');
    waits(false);
    d.resolve(1);
    await Promise.all([a, b]);
    expect(heard).toEqual(['a:true', 'b:true', 'a:false', 'b:false']);
  });

  it('two identical requests in flight share one fetch', async () => {
    const share = createRequestShare();
    const d = deferred<number>();
    const start = vi.fn(() => d.promise);
    const a = share.run('k', new AbortController().signal, start);
    const b = share.run('k', new AbortController().signal, start);
    d.resolve(7);
    expect(await a).toBe(7);
    expect(await b).toBe(7);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('a caller after the answer fetches again: only requests in flight are shared', async () => {
    const share = createRequestShare();
    const d = deferred<number>();
    const start = vi.fn(() => d.promise);
    const a = share.run('k', new AbortController().signal, start);
    const b = share.run('k', new AbortController().signal, start);
    const other = share.run('k2', new AbortController().signal, start);
    expect(start).toHaveBeenCalledTimes(2);
    d.resolve(1);
    await Promise.all([a, b, other]);
    // Settled: a Retry, the editor's Run again or a scope change must reach the server.
    await share.run('k', new AbortController().signal, start);
    expect(start).toHaveBeenCalledTimes(3);
  });

  it('the fetch is aborted only when every caller has gone', async () => {
    const share = createRequestShare();
    let sig: AbortSignal | null = null;
    const d = deferred<number>();
    const start = vi.fn((s: AbortSignal) => {
      sig = s;
      return d.promise;
    });
    const c1 = new AbortController();
    const c2 = new AbortController();
    const a = share.run('k', c1.signal, start);
    const b = share.run('k', c2.signal, start);
    expect(start).toHaveBeenCalledTimes(1);
    c1.abort();
    await expect(a).rejects.toMatchObject({ name: 'AbortError' });
    expect((sig as AbortSignal | null)?.aborted).toBe(false);
    c2.abort();
    await expect(b).rejects.toMatchObject({ name: 'AbortError' });
    expect((sig as AbortSignal | null)?.aborted).toBe(true);
    // Gone: the next caller starts a new fetch.
    const start2 = vi.fn(() => Promise.resolve(3));
    expect(await share.run('k', new AbortController().signal, start2)).toBe(3);
    expect(start2).toHaveBeenCalledTimes(1);
  });

  it('a failure is shared by the callers in flight but not kept', async () => {
    const share = createRequestShare();
    const d = deferred<number>();
    const start = vi.fn(() => d.promise);
    const a = share.run('k', new AbortController().signal, start);
    const b = share.run('k', new AbortController().signal, start);
    d.reject(new Error('down'));
    await expect(a).rejects.toThrow('down');
    await expect(b).rejects.toThrow('down');
    expect(start).toHaveBeenCalledTimes(1);
    const again = vi.fn(() => Promise.resolve(5));
    expect(await share.run('k', new AbortController().signal, again)).toBe(5);
    expect(again).toHaveBeenCalledTimes(1);
  });

  it('a shared request is shown while one waiting caller shows it (#813)', () => {
    const share = createRequestShare();
    let shown: () => boolean = () => true;
    const start = (_s: AbortSignal, on: () => boolean) => {
      shown = on;
      return new Promise<never>(() => undefined);
    };
    let a = true;
    let b = false;
    const gone = new AbortController();
    const wait = (s: AbortSignal, on: () => boolean) => {
      share.run('k', s, start, on).catch(() => undefined);
    };
    wait(gone.signal, () => a);
    wait(new AbortController().signal, () => b);
    expect(shown()).toBe(true);
    a = false;
    expect(shown()).toBe(false);
    b = true;
    expect(shown()).toBe(true);
    b = false;
    a = true;
    gone.abort();
    expect(shown()).toBe(false);
  });
});

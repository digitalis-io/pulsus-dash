import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** A fresh module each test: the flag lives in module memory for the page (plan #68 C1 §4.3). */
async function load(): Promise<typeof import('./failFlag')> {
  vi.resetModules();
  return import('./failFlag');
}

const KEY = 'pulsus-dash.engine-failed';
const REASON_KEY = 'pulsus-dash.engine-failed-reason';

describe('engine failure flag (T03-025)', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a throwing storage reads as not failed, and marking still holds for the page', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const f = await load();
    expect(f.sessionFailed()).toBe(false);
    expect(() => {
      f.markSessionFailed();
    }).not.toThrow();
    expect(f.sessionFailed()).toBe(true);
  });

  it('working storage keeps the flag for the session', async () => {
    const f = await load();
    expect(f.sessionFailed()).toBe(false);
    f.markSessionFailed();
    expect(sessionStorage.getItem(KEY)).toBe('1');
    expect(f.sessionFailed()).toBe(true);
    // A reload (a fresh module) reads it back.
    const g = await load();
    expect(g.sessionFailed()).toBe(true);
  });
});

describe('markOnFailure (plan #256 §3.2, §4.2)', () => {
  // Each test is a fresh session: a mark on a later page adds to the count.
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('marks the session on a rejection and rethrows; never for EngineAbsent or a value', async () => {
    const f = await load();
    const mark = vi.fn();
    const fail = f.markOnFailure(() => Promise.reject(new Error('x')), mark);
    await expect(fail()).rejects.toThrow('x');
    expect(mark).toHaveBeenCalledTimes(1);

    const absentMark = vi.fn();
    const absent = f.markOnFailure(
      () =>
        Promise.reject(
          Object.assign(new Error('the engine is not in this build'), { name: 'EngineAbsent' }),
        ),
      absentMark,
    );
    await expect(absent()).rejects.toThrow('the engine is not in this build');
    expect(absentMark).toHaveBeenCalledTimes(0);

    const okMark = vi.fn();
    const ok = f.markOnFailure((n: number) => Promise.resolve(n * 2), okMark);
    await expect(ok(21)).resolves.toBe(42);
    expect(okMark).toHaveBeenCalledTimes(0);
  });

  it('marks the session flag by default', async () => {
    const f = await load();
    await expect(f.markOnFailure(() => Promise.reject(new Error('y')))()).rejects.toThrow('y');
    expect(f.sessionFailed()).toBe(true);
    expect(sessionStorage.getItem(KEY)).toBe('1');
  });

  it('keeps the failure’s reason for the session (`data-engine-reason`, the boot log)', async () => {
    sessionStorage.clear();
    const f = await load();
    expect(f.sessionFailedReason()).toBeNull();
    await expect(
      f.markOnFailure(() => Promise.reject(new Error('engine status timeout')))(),
    ).rejects.toThrow('engine status timeout');
    expect(f.sessionFailedReason()).toBe('engine status timeout');
    expect(sessionStorage.getItem(KEY)).toBe('1');
    const g = await load();
    expect(g.sessionFailedReason()).toBe('engine status timeout');
  });
});

describe('the retry policy (a past failure retries; three in a row stop it)', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('no flag boots; one or two failures retry with the count and reason; three are off', async () => {
    const f = await load();
    expect(f.bootPolicy()).toEqual({ kind: 'boot' });
    sessionStorage.setItem(KEY, '1');
    expect(f.bootPolicy()).toEqual({ kind: 'retry', failures: 1, reason: 'earlier' });
    sessionStorage.setItem(KEY, '2');
    sessionStorage.setItem(REASON_KEY, 'engine status timeout');
    expect(f.bootPolicy()).toEqual({
      kind: 'retry',
      failures: 2,
      reason: 'engine status timeout',
    });
    sessionStorage.setItem(KEY, '3');
    expect(f.bootPolicy()).toEqual({ kind: 'off', failures: 3, reason: 'engine status timeout' });
    sessionStorage.setItem(KEY, '9');
    expect(f.bootPolicy().kind).toBe('off');
    // A flag from an older build (or any other value) counts as one failure.
    sessionStorage.setItem(KEY, 'yes');
    expect(f.bootPolicy()).toEqual({ kind: 'retry', failures: 1, reason: 'engine status timeout' });
  });

  it('the retrying reason names the count and the earlier reason', async () => {
    const f = await load();
    expect(f.retryingReason({ kind: 'retry', failures: 2, reason: 'engine status timeout' })).toBe(
      'retrying:2:engine status timeout',
    );
  });

  it('a retry counts before it boots, so a tab lost mid-boot still counts it', async () => {
    sessionStorage.setItem(KEY, '1');
    const f = await load();
    f.beginRetry();
    expect(sessionStorage.getItem(KEY)).toBe('2');
    // The failure of that retry is the same count, not one more.
    f.markSessionFailed('engine status timeout');
    expect(sessionStorage.getItem(KEY)).toBe('2');
    expect(f.sessionFailedReason()).toBe('engine status timeout');
  });

  it('a retry that boots clears the flag; a trap later on that page continues the count', async () => {
    sessionStorage.setItem(KEY, '2');
    const f = await load();
    f.beginRetry();
    f.retrySucceeded();
    expect(sessionStorage.getItem(KEY)).toBeNull();
    expect(sessionStorage.getItem(REASON_KEY)).toBeNull();
    expect(f.sessionFailed()).toBe(false);
    expect(f.bootPolicy()).toEqual({ kind: 'boot' });
    f.markSessionFailed('engine-trap');
    expect(sessionStorage.getItem(KEY)).toBe('3');
    const g = await load();
    expect(g.bootPolicy()).toEqual({ kind: 'off', failures: 3, reason: 'engine-trap' });
  });

  it('one page counts once, however many times it marks', async () => {
    const f = await load();
    f.markSessionFailed('a');
    f.markSessionFailed('engine-trap');
    expect(sessionStorage.getItem(KEY)).toBe('1');
    expect(f.sessionFailedReason()).toBe('engine-trap');
  });

  it('three failing loads in a row stop the auto-retry', async () => {
    const reject = () => Promise.reject(new Error('engine status timeout'));
    let f = await load();
    await expect(f.markOnFailure(f.asRetry(f.bootPolicy(), reject))()).rejects.toThrow();
    expect(sessionStorage.getItem(KEY)).toBe('1');
    for (const n of [2, 3]) {
      f = await load();
      const p = f.bootPolicy();
      expect(p).toEqual({ kind: 'retry', failures: n - 1, reason: 'engine status timeout' });
      await expect(f.markOnFailure(f.asRetry(p, reject))()).rejects.toThrow();
      expect(sessionStorage.getItem(KEY)).toBe(String(n));
    }
    f = await load();
    expect(f.bootPolicy()).toEqual({ kind: 'off', failures: 3, reason: 'engine status timeout' });
  });

  it('asRetry: a retry that boots clears the flag before the caller sees the backend', async () => {
    sessionStorage.setItem(KEY, '1');
    const f = await load();
    const p = f.bootPolicy();
    let seen: boolean | null = null;
    const boot = f.markOnFailure(f.asRetry(p, () => Promise.resolve('backend')));
    await expect(
      boot().then((b) => {
        seen = f.sessionFailed();
        return b;
      }),
    ).resolves.toBe('backend');
    expect(seen).toBe(false);
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it('asRetry leaves a first boot as it is', async () => {
    const f = await load();
    const load1 = vi.fn(() => Promise.resolve(1));
    await f.asRetry({ kind: 'boot' }, load1)();
    expect(load1).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it('the Retry GPU reset clears the count, the reason and the page flag', async () => {
    sessionStorage.setItem(KEY, '3');
    sessionStorage.setItem(REASON_KEY, 'x');
    const f = await load();
    f.markSessionFailed('y');
    f.clearSessionFailed();
    expect(f.sessionFailed()).toBe(false);
    expect(f.bootPolicy()).toEqual({ kind: 'boot' });
    expect(sessionStorage.getItem(KEY)).toBeNull();
    expect(sessionStorage.getItem(REASON_KEY)).toBeNull();
  });
});

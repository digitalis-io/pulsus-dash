/**
 * unit:boot-tiers: every boot failure tries the next tier (MT, MT on WebGL2, ST on WebGL2) before
 * Canvas 2D, logs one line per failed tier and names every reason; a build defect stops the chain.
 * The failures are forced through the real `loadBackend` with fake workers: WebGPU without an
 * adapter or with a device request that rejects (the worker falls to WebGL2 itself, or throws), a
 * page that is not cross-origin isolated, and a render worker whose script does not load.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attemptsFor, bootChain, type Attempt } from './bootChain';
import { canvas2dReason, chooseEngine, type Probe } from './select';
import { loadBackend, type Backend, type WorkerLike } from './wasm/engine';

/** A render worker: `script` says what its script does once spawned. */
class Worker implements WorkerLike {
  readonly sent: { t: string; forceT2?: boolean }[] = [];
  private readonly listeners = new Map<string, ((e: unknown) => void)[]>();
  constructor(private readonly script: (w: Worker, boot: { forceT2: boolean }) => void) {}
  postMessage(msg: unknown): void {
    const m = msg as { t: string; forceT2: boolean };
    this.sent.push(m);
    if (m.t === 'boot') {
      queueMicrotask(() => {
        this.script(this, m);
      });
    }
  }
  terminate(): void {
    // Nothing runs.
  }
  addEventListener(type: string, cb: (e: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb]);
  }
  emit(type: string, e: unknown): void {
    for (const cb of this.listeners.get(type) ?? []) cb(e);
  }
  message(data: unknown): void {
    this.emit('message', { data });
  }
}

/** The engine's own GPU start (`Gpu::init`): WebGPU, else WebGL2 in the same worker. */
const status = (w: Worker, s: number, reason?: string): void => {
  w.message({ t: 'loaded' });
  w.message({ t: 'status', status: s, adapter: s === 4 ? '' : 'gpu', cb: 0, reason });
};

function boot(
  script: (w: Worker, a: Attempt) => void,
  workers: Worker[] = [],
  spawn?: () => WorkerLike,
): (a: Attempt) => Promise<Backend> {
  return (a) =>
    loadBackend({
      forceT2: a.forceT2,
      mode: a.mode,
      markFailed: () => {
        throw new Error('a boot failure must not mark the session');
      },
      compile: () => Promise.resolve({} as WebAssembly.Module),
      spawnRender:
        spawn ??
        (() => {
          const w = new Worker((x) => {
            script(x, a);
          });
          workers.push(w);
          return w;
        }),
      spawnPool: () => new Worker(() => undefined),
      timeoutMs: 10_000,
    });
}

const ALL: Probe = {
  search: '',
  buildFlag: undefined,
  isolated: true,
  offscreen: true,
  webgpu: true,
  webgl2: true,
  waitAsync: true,
  failedThisSession: false,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('unit:boot-tiers', () => {
  it('the tiers of each choice, in order', () => {
    expect(attemptsFor({ mode: 'mt', forceT2: false })).toEqual([
      { mode: 'mt', forceT2: false },
      { mode: 'mt', forceT2: true },
      { mode: 'st', forceT2: true },
    ]);
    expect(attemptsFor({ mode: 'mt', forceT2: true })).toEqual([
      { mode: 'mt', forceT2: true },
      { mode: 'st', forceT2: true },
    ]);
    expect(attemptsFor({ mode: 'st', forceT2: false })).toEqual([
      { mode: 'st', forceT2: false },
      { mode: 'st', forceT2: true },
    ]);
  });

  it('WebGPU adapter null: the worker itself starts WebGL2 (status 2), ready on the first tier', async () => {
    const log = vi.fn();
    const r = await bootChain(
      attemptsFor({ mode: 'mt', forceT2: false }),
      boot((w) => {
        status(w, 2);
      }),
      log,
    );
    expect(r.attempt).toEqual({ mode: 'mt', forceT2: false });
    expect(r.backend.tier).toBe('t2');
    expect(log).not.toHaveBeenCalled();
  });

  it('WebGPU device request rejecting and throwing out of the start: MT on WebGL2 next', async () => {
    const log = vi.fn();
    const workers: Worker[] = [];
    const r = await bootChain(
      attemptsFor({ mode: 'mt', forceT2: false }),
      boot((w, a) => {
        if (a.forceT2) status(w, 2);
        else status(w, 4, 'requestDevice rejected: limit maxStorageBuffersPerShaderStage');
      }, workers),
      log,
    );
    expect(r.attempt).toEqual({ mode: 'mt', forceT2: true });
    expect(r.backend.tier).toBe('t2');
    expect(workers.map((w) => w.sent[0]?.forceT2)).toEqual([false, true]);
    expect(log.mock.calls).toEqual([
      [
        // #611: the status's category only, never the driver's words.
        'pulsus engine: mt failed: engine status 4; trying mt-webgl2',
      ],
    ]);
  });

  it('a WebGPU start that traps the worker before its status: the next tier, the session unmarked', async () => {
    const log = vi.fn();
    const r = await bootChain(
      attemptsFor({ mode: 'mt', forceT2: false }),
      boot((w, a) => {
        w.message({ t: 'loaded' });
        if (a.forceT2) status(w, 2);
        else w.emit('error', { message: 'unreachable executed' });
      }),
      log,
    );
    expect(r.attempt).toEqual({ mode: 'mt', forceT2: true });
    expect(log.mock.calls).toEqual([
      ['pulsus engine: mt failed: engine status worker-error; trying mt-webgl2'],
    ]);
  });

  it('crossOriginIsolated false: the single-thread engine, its tiers only', async () => {
    const choice = chooseEngine({ ...ALL, isolated: false });
    expect(choice).toEqual({ kind: 'wasm', forceT2: false, mode: 'st' });
    if (choice.kind !== 'wasm') throw new Error('not the engine');
    const r = await bootChain(
      attemptsFor(choice),
      boot((w) => {
        status(w, 1);
      }),
      vi.fn(),
    );
    expect(r.attempt).toEqual({ mode: 'st', forceT2: false });
    expect(r.backend.mode).toBe('st');
  });

  it('MT fails on both GPUs: the single-thread engine on WebGL2 boots', async () => {
    const r = await bootChain(
      attemptsFor({ mode: 'mt', forceT2: false }),
      boot((w, a) => {
        status(w, a.mode === 'st' ? 2 : 4);
      }),
      vi.fn(),
    );
    expect(r.attempt).toEqual({ mode: 'st', forceT2: true });
  });

  it('a worker script that does not load (CSP, Trusted Types, 404): every tier, then every reason', async () => {
    const log = vi.fn();
    const chain = bootChain(
      attemptsFor({ mode: 'mt', forceT2: false }),
      boot((w) => {
        // The script never ran: an error event without a message.
        w.emit('error', {});
      }, []),
      log,
    );
    await expect(chain).rejects.toThrow(
      'mt: engine status worker-error; mt-webgl2: engine status worker-error; ' +
        'st-webgl2: engine status worker-error',
    );
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('a worker that cannot be created (a Trusted Types policy refusing it): every tier, then Canvas 2D', async () => {
    const chain = bootChain(
      attemptsFor({ mode: 'mt', forceT2: true }),
      boot(
        () => undefined,
        [],
        () => {
          throw new TypeError('pulsus-engine: not an engine worker script');
        },
      ),
      vi.fn(),
    );
    await expect(chain).rejects.toThrow('mt-webgl2: startup-error; st-webgl2: startup-error');
  });

  it('a wasm the manifest refuses stops the chain at once (no other tier fetched)', async () => {
    const boot1 = vi.fn(() =>
      Promise.reject(
        Object.assign(new Error('engine_integrity_failed'), { name: 'EngineIntegrity' }),
      ),
    );
    await expect(
      bootChain(attemptsFor({ mode: 'mt', forceT2: false }), boot1, vi.fn()),
    ).rejects.toThrow('engine_integrity_failed');
    expect(boot1).toHaveBeenCalledTimes(1);
  });

  it('a build defect stops the chain at once', async () => {
    const boot1 = vi.fn(() =>
      Promise.reject(
        Object.assign(new Error('the engine is not in this build'), { name: 'EngineAbsent' }),
      ),
    );
    await expect(
      bootChain(attemptsFor({ mode: 'mt', forceT2: false }), boot1, vi.fn()),
    ).rejects.toThrow('the engine is not in this build');
    expect(boot1).toHaveBeenCalledTimes(1);
  });

  it('a session marked by an earlier failure names it on a Canvas 2D page', () => {
    expect(canvas2dReason({ ...ALL, failedThisSession: true }, 'mt: engine status timeout')).toBe(
      'boot-failed:mt: engine status timeout',
    );
  });
});

describe('boot failures name categories only (#611, T05-013)', () => {
  const SENTINELS = [
    'SENTINEL_LABEL_job=checkout',
    'SENTINEL_TOKEN_s3cr3t',
    '/src/SENTINEL/path.rs',
  ];
  const leaky = `boom ${SENTINELS.join(' ')}`;
  const REASON = 'pulsus-dash.engine-failed-reason';

  afterEach(() => {
    sessionStorage.clear();
  });

  /** Each tier fails a different way, each carrying the sentinels; `bootsAt` boots instead. */
  const failing =
    (bootsAt: string | null) =>
    (w: Worker, a: Attempt): void => {
      const name = a.forceT2 ? `${a.mode}-webgl2` : a.mode;
      if (name === bootsAt) {
        status(w, 2);
        return;
      }
      if (name === 'mt') status(w, 4, leaky);
      else {
        w.message({ t: 'loaded' });
        w.emit('error', { message: leaky, filename: '/src/SENTINEL/path.rs' });
      }
    };

  /** The tier whose worker factory throws, the sentinels in its message. */
  const spawnThrows = (inner: (a: Attempt) => Promise<Backend>) => (a: Attempt) =>
    a.mode === 'st'
      ? boot(
          () => undefined,
          [],
          () => {
            throw new TypeError(leaky);
          },
        )(a)
      : inner(a);

  it('a retry that boots: the log names categories, nothing is stored', async () => {
    const { markOnFailure } = await import('./failFlag');
    const log = vi.fn();
    const r = await markOnFailure(() =>
      bootChain(attemptsFor({ mode: 'mt', forceT2: false }), boot(failing('mt-webgl2')), log),
    )();
    expect(r.attempt).toEqual({ mode: 'mt', forceT2: true });
    const out = log.mock.calls.flat().map(String).join('\n');
    expect(out).toBe('pulsus engine: mt failed: engine status 4; trying mt-webgl2');
    for (const x of SENTINELS) expect(out).not.toContain(x);
    expect(sessionStorage.getItem(REASON)).toBeNull();
  });

  it('exhausted retries: the log, the rejection and the stored reason name categories only', async () => {
    const { markOnFailure, sessionFailedReason, clearSessionFailed } = await import('./failFlag');
    clearSessionFailed();
    const log = vi.fn();
    const chain = markOnFailure(() =>
      bootChain(attemptsFor({ mode: 'mt', forceT2: false }), spawnThrows(boot(failing(null))), log),
    )();
    const want =
      'mt: engine status 4; mt-webgl2: engine status worker-error; st-webgl2: startup-error';
    await expect(chain).rejects.toThrow(want);
    expect(sessionStorage.getItem(REASON)).toBe(want);
    expect(sessionFailedReason()).toBe(want);
    const out = [...log.mock.calls.flat().map(String), sessionStorage.getItem(REASON) ?? ''].join(
      '\n',
    );
    for (const x of SENTINELS) expect(out).not.toContain(x);
    clearSessionFailed();
  });
});

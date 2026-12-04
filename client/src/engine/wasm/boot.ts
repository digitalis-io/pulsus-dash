/**
 * Boots the render worker (plan #68 C1 §4.1, T03 §4.2): `boot` with the compiled `Module`, then
 * the first `status`. On status 1 or 2 the render worker starts the rayon pool, asking for each
 * pool thread with `spawn-pool{ptr}`; this module starts a pool worker on the same module and
 * shared memory for each. No status within the timeout of the worker's `loaded` (its script has
 * loaded and runs) counts as Failed; the script's download is not timed. The main thread never
 * instantiates the module (T03-003).
 *
 * Plan #68 C2d2: in ST (`mode: 'st'`) the boot message has no pool size, no pool worker is ever
 * started, and the worker's `input-ack` messages go to `onInputAck`.
 */
import {
  BOOT_TIMEOUT_MS,
  CAP_DPCB,
  CAP_ISOLATED,
  CAP_OFFSCREEN,
  CAP_WAIT_ASYNC,
  CAP_WEBGPU,
} from './layout.gen';
import type { MainToRender, PoolMessage, RenderToMain } from './protocol';

/** What the adapter needs of a `Worker` (tests pass fakes). */
export interface WorkerLike {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  addEventListener(type: 'message' | 'error', cb: (e: unknown) => void): void;
}

export type Status = Extract<RenderToMain, { t: 'status' }>;

export interface RenderOptions {
  readonly module: WebAssembly.Module;
  readonly forceT2: boolean;
  /** Plan #68 C2d2: the shared-memory engine or the single-thread one (default `mt`). */
  readonly mode?: 'mt' | 'st';
  readonly fault: string | undefined;
  readonly spawnRender: () => WorkerLike;
  readonly spawnPool: () => WorkerLike;
  readonly timeoutMs: number;
  /**
   * How long the worker's script may take to load (its `loaded`) before the boot fails; default
   * `LOAD_TIMEOUT_MS`. A slow network gets this long, not the boot timeout.
   */
  readonly loadTimeoutMs?: number;
  /** `events` from the render worker. */
  readonly onEvents: (json: string) => void;
  /** An uncaught error in the render worker (a trap). */
  readonly onError: (e: unknown) => void;
  /** #611: the render worker or a pool worker panicked (its trap follows, or never comes). */
  readonly onPanic?: () => void;
  /** ST: the worker returned a batch (`input-ack`). */
  readonly onInputAck?: (m: Extract<RenderToMain, { t: 'input-ack' }>) => void;
  /** Plan #68 D2: the boot epoch the worker's chunk references carry (default 1). */
  readonly epoch?: number;
  /** Plan #68 D2 (MT): `decode-credit`, `decoded`, `decode-failed`, `chunk-missing`, `chunk-stats`. */
  readonly onDecode?: (
    m: Extract<
      RenderToMain,
      { t: 'decode-credit' | 'decoded' | 'decode-failed' | 'chunk-missing' | 'chunk-stats' }
    >,
  ) => void;
  /** The probe build: the input ring's start (`BootMessage.ringStart`). */
  readonly ringStart?: number;
  /** The probe build: the worker's `probe-input` reply. */
  readonly onProbeInput?: (json: string) => void;
  /** The probe build (plan #68 C2d1 §3.2): the worker's `probe-synth` acknowledgement. */
  readonly onProbeSynth?: (m: Extract<RenderToMain, { t: 'probe-synth' }>) => void;
  /** The probe build: the worker's `probe-chunk` answer. */
  readonly onProbeChunk?: (m: Extract<RenderToMain, { t: 'probe-chunk' }>) => void;
  /** #69 Part 1: the fallback faces the worker's text needs. */
  readonly onFaceNeed?: (files: readonly string[]) => void;
  /** #69 Part 1 (the test build): a hook's reply. */
  readonly onProbeReply?: (req: number, json: string) => void;
}

export interface RenderHandle {
  readonly worker: WorkerLike;
  /** The first status, or null when none came in time. */
  readonly status: Promise<Status | null>;
  /**
   * Why `status` is null, as a category (#611: never the error's text): `timeout`,
   * `load-timeout` or `worker-error`.
   */
  failure(): BootFailure;
  /** Ends the render and pool workers. */
  terminate(): void;
}

/** Why a boot found no status (#611): a category, never the error's text. */
export type BootFailure = 'timeout' | 'load-timeout' | 'worker-error';

/** `clamp(hwc − 3 − clamp(⌊hwc/4⌋, 1, 3), 1, 6)`: the pool beside render, data and main. */
export function poolSize(hwc: number): number {
  const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
  return clamp(hwc - 3 - clamp(Math.floor(hwc / 4), 1, 3), 1, 6);
}

/** The T03 §9.1 capability bits of this page (WebGL2 is probed by the render worker). */
export function capabilityBits(): number {
  const g = globalThis as typeof globalThis & { crossOriginIsolated?: boolean };
  let bits = 0;
  if (g.crossOriginIsolated ?? false) bits |= CAP_ISOLATED;
  if (
    typeof HTMLCanvasElement !== 'undefined' &&
    'transferControlToOffscreen' in HTMLCanvasElement.prototype
  ) {
    bits |= CAP_OFFSCREEN;
  }
  if (typeof navigator !== 'undefined' && 'gpu' in navigator) bits |= CAP_WEBGPU;
  if (typeof (Atomics as { waitAsync?: unknown }).waitAsync === 'function') bits |= CAP_WAIT_ASYNC;
  if (
    typeof ResizeObserverEntry !== 'undefined' &&
    'devicePixelContentBoxSize' in ResizeObserverEntry.prototype
  ) {
    bits |= CAP_DPCB;
  }
  return bits;
}

/** The fault of each boot (fault builds only; a release build drops this block). */
export async function bootFaults(): Promise<(restart: boolean) => string | undefined> {
  if (import.meta.env.VITE_ENGINE_FAULTS === '1') {
    const f = await import('../faults');
    const search = typeof location === 'undefined' ? '' : location.search;
    const site = f.installFaults('__pulsus_engine_fault__:boot', f.faultOf(search));
    return (restart) => site.bootFault(restart);
  }
  return () => undefined;
}

export function startRender(o: RenderOptions): RenderHandle {
  const st = o.mode === 'st';
  const worker = o.spawnRender();
  const pools: WorkerLike[] = [];
  let memory: WebAssembly.Memory | null = null;
  let settle: (s: Status | null) => void = () => undefined;
  const status = new Promise<Status | null>((resolve) => {
    settle = resolve;
  });
  let why: BootFailure = 'timeout';
  // The boot timeout runs from the worker's `loaded`, not its spawn: fetching the worker's script
  // (on a dev server, its whole module graph) over a slow network is not a slow boot (T03 §9.3).
  // The load itself has its own, longer, ceiling.
  let loaded = false;
  /**
   * #611: set before the workers are ended; from then on every message and error of this handle's
   * workers (a late `spawn-pool`, a probe reply, a credit) is dropped at the listener.
   */
  let retired = false;
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
    why = 'load-timeout';
    settle(null);
  }, o.loadTimeoutMs ?? LOAD_TIMEOUT_MS);
  const end = (): void => {
    retired = true;
    clearTimeout(timer);
    worker.terminate();
    for (const p of pools.splice(0)) p.terminate();
  };
  worker.addEventListener('message', (e) => {
    if (retired) return;
    const m = (e as MessageEvent<RenderToMain>).data;
    switch (m.t) {
      case 'loaded':
        if (loaded) return;
        loaded = true;
        clearTimeout(timer);
        timer = setTimeout(() => {
          settle(null);
        }, o.timeoutMs);
        return;
      case 'status':
        clearTimeout(timer);
        memory = m.memory ?? null;
        settle(m);
        return;
      case 'input-ack':
        o.onInputAck?.(m);
        return;
      case 'decode-credit':
      case 'decoded':
      case 'decode-failed':
      case 'chunk-missing':
      case 'chunk-stats':
        o.onDecode?.(m);
        return;
      case 'panic':
        o.onPanic?.();
        return;
      case 'startup-failed':
        // #611: a step after the status threw (the pool's start): the worker set has failed.
        o.onError(m);
        return;
      case 'pool-error':
        return;
      case 'spawn-pool': {
        if (memory === null || st) return;
        const msg: PoolMessage = { t: 'pool', module: o.module, memory, ptr: m.ptr };
        try {
          const p = o.spawnPool();
          pools.push(p);
          // #611: a pool thread's panic or failure fails the worker set, as a render trap does
          // (a pool that dies never returns its work). The host handles one failure per boot.
          p.addEventListener('message', (pe) => {
            if (retired) return;
            const pm = (pe as MessageEvent<RenderToMain>).data;
            if (pm.t === 'panic') o.onPanic?.();
            else if (pm.t === 'pool-error') o.onError(pm);
          });
          p.addEventListener('error', (pe) => {
            // #611: cancelled first, so the browser never reports its message or file.
            (pe as { preventDefault?: () => void } | null)?.preventDefault?.();
            if (!retired) o.onError(pe);
          });
          p.postMessage(msg);
        } catch (err) {
          // A pool that cannot be made or started fails the worker set too.
          o.onError(err);
        }
        return;
      }
      case 'events':
        o.onEvents(m.json);
        return;
      case 'probe-input':
        o.onProbeInput?.(m.json);
        return;
      case 'probe-synth':
        o.onProbeSynth?.(m);
        return;
      case 'probe-chunk':
        o.onProbeChunk?.(m);
        return;
      case 'face-need':
        o.onFaceNeed?.(m.files);
        return;
      case 'probe-reply':
        o.onProbeReply?.(m.req, m.json);
        return;
    }
  });
  worker.addEventListener('error', (e) => {
    // #611: cancelled first, so the browser never reports its message or file; a live worker's
    // error then goes to recovery as a category.
    (e as { preventDefault?: () => void } | null)?.preventDefault?.();
    if (retired) return;
    clearTimeout(timer);
    // Before a status this is the boot's failure (a script that did not load, or a throw).
    why = 'worker-error';
    settle(null);
    o.onError(e);
  });
  const boot: MainToRender = {
    t: 'boot',
    module: o.module,
    forceT2: o.forceT2,
    mode: st ? 'st' : 'mt',
    caps: capabilityBits(),
    mainTimeOrigin: typeof performance === 'undefined' ? 0 : performance.timeOrigin,
    epoch: o.epoch ?? 1,
    ...(st
      ? {}
      : {
          pool: poolSize(typeof navigator === 'undefined' ? 4 : navigator.hardwareConcurrency || 4),
        }),
    ...(o.fault === undefined ? {} : { fault: o.fault }),
    ...(o.ringStart === undefined || st ? {} : { ringStart: o.ringStart }),
  };
  try {
    worker.postMessage(boot);
  } catch (err) {
    // The boot post threw: nothing of this start outlives it (#611).
    end();
    throw err;
  }
  return {
    worker,
    status,
    failure: () => why,
    terminate: end,
  };
}

/** How long the render worker's script may take to arrive (its `loaded`) on a slow network. */
export const LOAD_TIMEOUT_MS = 60_000;

export { BOOT_TIMEOUT_MS };

/**
 * The WASM engine backend (plan #68 C1 §4.1–§4.3): compiles the engine (integrity-checked), boots
 * the render worker, routes its events to the frames and owns the restart policy. Loaded on the
 * first chart frame (`engine/index.ts`); `engine/route.ts` binds frames to it.
 *
 * | Condition | Behaviour |
 * |---|---|
 * | Status 4, a compile or integrity failure, a worker error before its status, no status in 10 s of the worker's `loaded`, or no `loaded` in 60 s | `loadBackend` rejects, naming why; the session is not marked here |
 * | A trap after at least one `drawn`, the first on the page | one restart: new workers from the same `Module`; every frame `onFail('restart')` |
 * | A trap on WebGPU (T1) before any `drawn`, the first on the page | one restart on WebGL2 (forced), as above |
 * | A trap before any `drawn`, a second trap, a restart that does not reach status 1 or 2 in 10 s, or `fatal` | `markFailed()`; every frame `onFail('trap')`; after `fatal` the worker stays as the DSF decoder (#611) |
 *
 * Part C2a1 (§3.1, §4.1): each status (boot, restart) gets a new input ring on the worker's memory
 * before any queued `create` is posted; a frame's camera and size reach the ring only after the
 * worker reports it `created`. Frame ids count up from 1 per worker and are never reused.
 *
 * Plan #68 C2d2 (§3.3): with `mode: 'st'` it compiles the single-thread engine
 * (`virtual:dash-engine-st`, integrity-checked by the same manifest), spawns only the ST render
 * worker, and each status gets a `BatchRing` (input by batches, `input-ack` routed to it) in place
 * of the shared-memory `InputRing`. Restart, fallback and the session flag are as in MT.
 *
 * Plan #68 D2 (§3.1, §4.1–§4.3; MT only): `openDecode` starts a DSF decode on the worker
 * (`decode-begin`) and returns its session: each read posted as `decode-chunk` (a copy,
 * transferred), credits and the result routed back by request. At most two are open; a third is
 * declined `busy` (the API layer's `streamDecoder` then queues the body until one ends, #556).
 * Each status gets a boot epoch (1, then +1 per restart) that the worker's chunk references carry.
 *
 * #611: an answer in flight survives the engine's death. Each session keeps its reads until the
 * result: a restart begins it again on the new worker with every read (a session opened while the
 * engine restarts waits for it), and credits already passed on are not passed on twice. A fatal
 * report (`fatal` from a running worker: its GPU is gone, not its thread) keeps that worker as the
 * page's DSF decoder (its frames disposed there): the decodes in flight finish and later bodies
 * decode there, by value. Only a trap that ends the engine (or the kept decoder trapping) ends the
 * open sessions as `gone` (the caller retries once as JSON) and calls `onDecoderLost`. Every
 * restart and fatal failure logs its reason (`failureReason`: a panic the worker posted, the error,
 * or out of memory) and marks it `rum:engine_restart` or `rum:engine_fatal`.
 *
 * The session flag is injected (`markFailed`): this directory imports only `../api` (T03-001).
 */
import type { FrameInit, SeriesFrame } from '../api';
import {
  BOOT_TIMEOUT_MS,
  bootFaults,
  errorMessage,
  startRender,
  type RenderHandle,
  type Status,
  type WorkerLike,
} from './boot';
import { WasmFrame, type Port } from './frame';
import { fetchEngineWasm } from './integrity';
import { loadFallbackFace, loadText, type TextResources } from './atlas';
import {
  CB_BYTES,
  OFF_INPUT_BAD,
  OFF_INPUT_HEAD,
  OFF_INPUT_IDLE,
  OFF_INPUT_OVERFLOW,
  OFF_INPUT_TAIL,
} from './layout.gen';
import { register, setReleaser, type ChunkRef } from './chunkRefs';
import type { DecodedHeadWire, MainToRender, RenderEvent, RenderToMain } from './protocol';
import { BatchRing, InputRing, type FrameRing, type InputRec } from './ring';
import { spawnPool, spawnRender, spawnRenderSt } from './workers';

export type { WorkerLike } from './boot';

export interface EngineOptions {
  readonly forceT2: boolean;
  /** `markSessionFailed` (failFlag.ts). */
  readonly markFailed: () => void;
  /**
   * #611: no worker decodes DSF any more (the engine trapped for good): the range decoder slot is
   * cleared. A fatal report keeps its worker as the page's decoder, so it does not call this.
   */
  readonly onDecoderLost?: () => void;
  /** Plan #68 C2d2: the shared-memory engine (default) or the single-thread one. */
  readonly mode?: 'mt' | 'st';
  /** Tests: the module, worker factories and the boot timeout. */
  readonly compile?: (mode: 'mt' | 'st') => Promise<WebAssembly.Module>;
  /**
   * #69 Part 1 §4.1: the text resources (atlases, UI faces) and the lazy fallback faces; defaults
   * to the verified assets in a real build, none in tests that pass `compile`.
   */
  readonly text?: () => Promise<TextResources | null>;
  readonly fallbackFace?: (file: string) => Promise<Uint8Array>;
  readonly spawnRender?: () => WorkerLike;
  readonly spawnPool?: () => WorkerLike;
  readonly timeoutMs?: number;
  /** Fault builds with `?probe=1` only (`dev/engineProbe.ts`). */
  readonly probe?: EngineProbe;
}

/** The probe's hooks into the engine (plan #68 C2a1 §3.4, §3.5). */
export interface EngineProbe {
  /** The input ring's counters start here (the probe build's `engine_probe_ring_start`). */
  readonly ringStart?: number;
  /** Each status: the running engine's ring and counters. */
  onHost(h: ProbeHost): void;
}

/** What `__dashProbe` reads of the running engine (fault builds only; plan #68 C2a1 §3.4). */
export interface ProbeHost {
  /** The running engine's sink: the input ring (MT) or the batch ring (ST). */
  readonly ring: FrameRing;
  /** ST (plan #68 C2d2): batches posted and the most in flight; zeros in MT. */
  batches(): { batches: number; inFlightMax: number };
  counters(): { head: number; tail: number };
  overflow(): number;
  idle(): boolean;
  inputLog(): Promise<InputRec[]>;
  /** `INPUT_BAD`: records the worker rejected. */
  bad(): number;
  /** The probe build (plan #68 C2b §3.4): the worker holds frame `id` after seq `seq`, or not. */
  freeze(id: number, seq: number): void;
  unfreeze(id: number): void;
  /** The probe build (plan #68 C2c2 S11): every renderer made again. */
  renew(): void;
  /**
   * The probe build (plan #68 C2d1 §3.2): F1c of `series` × `points` as frame `id`'s data; resolves
   * on the worker's acknowledgement, or `ok: false` when the engine restarts or fails first.
   */
  synth(id: number, series: number, points: number): Promise<SynthAck>;
  /** The probe build: frame `id`'s current chunk, or null. */
  chunk(id: number): Promise<ChunkInfo | null>;
  /** The probe build (plan #68 C2d1): the render worker traps. */
  trap(): void;
  /** Plan #68 D2: the worker's chunk table and its decodes in flight (null in ST). */
  chunks(): Promise<ChunkStats | null>;
}

/**
 * `synth`'s outcome: `bytes` of values held. Not `ok`: `alloc` (the worker's allocation failed;
 * the frame is unchanged), `restart` or `fatal` (the engine went first), `timeout` (no answer).
 */
export interface SynthAck {
  readonly ok: boolean;
  readonly bytes: number;
  readonly reason?: 'alloc' | 'restart' | 'fatal' | 'timeout';
}

/** A frame's chunk as the probe build describes it: series, samples of series 0, value bytes. */
export interface ChunkInfo {
  readonly series: number;
  readonly points: number;
  readonly bytes: number;
}

export interface Backend {
  readonly tier: 't1' | 't2';
  /** The engine mode: only MT decodes DSF (plan #68 D2 §0). */
  readonly mode: 'mt' | 'st';
  createFrame(
    canvas: OffscreenCanvas,
    init: FrameInit,
    onFail: (reason: string) => void,
  ): WasmFrame;
  /**
   * MT (plan #68 D2 §3.1): a DSF decode on the worker. Throws an `EngineDeclined`-named error
   * (`busy` with two open, `gone` without a running engine); the result rejects with one (`limit`,
   * `ids`, `busy`, `gone`) or with a `DecodeFailed`-named error (`error`, `invalid`).
   */
  openDecode(): DecodeSessionLike;
  /** Plan #68 D2 §4.2: `series` (by identity) is the worker's chunk `ref` (`chunkRefs.register`). */
  registerChunk(series: readonly SeriesFrame[], ref: ChunkRef): void;
  /** A decoded chunk no array will hold: `chunk-release` now (review r1 #2). */
  releaseChunk(ref: ChunkRef): void;
  /** The test build's hooks (#69 Part 1 §5): a request to the worker and its JSON reply. */
  hook(msg: (req: number) => MainToRender): Promise<string>;
  /** The engine frame of a ChartFrame's `FrameInit.id`, for the test build's hooks. */
  frameOf(frameId: string): WasmFrame | null;
}

/** A decoded range as the worker posts it (the API layer's `DecodedRange`). */
export interface DecodedMessage {
  readonly chunk: number;
  readonly epoch: number;
  readonly head: DecodedHeadWire;
  readonly ts: Float64Array;
  readonly vs: readonly Float64Array[];
}

/** One decode (the API layer's `DecodeSession`). */
export interface DecodeSessionLike {
  post(buf: ArrayBuffer): void;
  end(): void;
  abort(): void;
  onCredit(cb: (bytes: number) => void): void;
  readonly result: Promise<DecodedMessage>;
}

/** The worker's chunk table: entries, bytes, bytes no frame holds, decodes in flight. */
export interface ChunkStats {
  readonly count: number;
  readonly bytes: number;
  readonly unheld: number;
  readonly inflight: number;
}

/** What a failure report knows: a panic the worker posted, its error event's message, its memory. */
export interface FailureFacts {
  readonly panic: string | null;
  readonly error: string | null;
  readonly memoryBytes?: number;
}

/** The engine's memory maximum (`--max-memory`, both engines). */
const MAX_MEMORY_BYTES = 2 ** 31;
/** A trap with the memory within this of its maximum is an allocation that failed. */
const OOM_SLACK_BYTES = 64 << 20;

/**
 * Why the engine trapped (#611): the panic the worker posted before it, else the error event's
 * message; with the memory at its maximum, out of memory (an allocation failure aborts without a
 * panic).
 */
export function failureReason(f: FailureFacts): string {
  if (f.panic !== null) return `panic: ${f.panic}`;
  const error = f.error ?? 'an uncaught error';
  if (f.memoryBytes !== undefined && f.memoryBytes >= MAX_MEMORY_BYTES - OOM_SLACK_BYTES) {
    return `out of memory (${String(Math.round(f.memoryBytes / 2 ** 20))} MiB): ${error}`;
  }
  return `trap: ${error}`;
}

/** `rum:engine_restart` or `rum:engine_fatal` (#611): the reason in perf telemetry, every build. */
function markFailure(
  name: 'rum:engine_restart' | 'rum:engine_fatal',
  detail: { reason: string; mode: 'mt' | 'st'; tier: 't1' | 't2' },
): void {
  if (typeof performance === 'undefined' || typeof performance.mark !== 'function') return;
  try {
    performance.mark(name, { detail });
  } catch {
    // A browser without mark details: the console line still names the reason.
  }
}

/** DSF decodes open at once (`DecodeService::MAX_IN_FLIGHT`). */
const MAX_DECODES = 2;
/** Request ids, page-unique. */
let nextReq = 1;

/** The engine declined a body: the caller retries it once as JSON. */
function declined(reason: 'limit' | 'ids' | 'busy' | 'gone', message?: string): Error {
  return Object.assign(new Error(message ?? `the engine declined the body (${reason})`), {
    name: 'EngineDeclined',
    reason,
  });
}

/** An open decode as the host routes it. */
interface Session {
  credit: (bytes: number) => void;
  readonly resolve: (m: DecodedMessage) => void;
  readonly reject: (e: Error) => void;
  /**
   * #611: every read posted, kept until the result, so a restarted worker decodes them again
   * (never fetched again as JSON).
   */
  readonly reads: ArrayBuffer[];
  ended: boolean;
  /** Bytes posted, and credited to the caller (never more than posted). */
  posted: number;
  credited: number;
  /** Credits a replay repeats (the bytes credited before it): swallowed, not passed on. */
  skip: number;
}

/** Fetches (with integrity) and compiles the engine; never instantiates it here. */
async function compileEngine(mode: 'mt' | 'st'): Promise<WebAssembly.Module> {
  const { wasmUrl } =
    mode === 'st' ? await import('virtual:dash-engine-st') : await import('virtual:dash-engine');
  if (wasmUrl === null) {
    // Not a boot failure: `markOnFailure` leaves the session unmarked (plan #256 §3.2).
    throw Object.assign(new Error('the engine is not in this build'), { name: 'EngineAbsent' });
  }
  const r = await fetchEngineWasm(wasmUrl, {
    fetch: globalThis.fetch.bind(globalThis),
    dev: import.meta.env.DEV,
  });
  // A wasm the manifest refuses (twice) is not this browser's failure: no other tier is tried.
  if (!r.ok) throw Object.assign(new Error(r.reason), { name: 'EngineIntegrity' });
  return WebAssembly.compileStreaming(r.response);
}

function showStatus(s: number, mode: 'mt' | 'st', adapter?: string): void {
  if (typeof document === 'undefined') return;
  const d = document.documentElement.dataset;
  d['dashStatus'] = String(s);
  d['dashMode'] = mode;
  if (adapter !== undefined) d['dashAdapter'] = adapter;
}

const ready = (s: Status | null): boolean => s !== null && (s.status === 1 || s.status === 2);

interface Entry {
  readonly frame: WasmFrame;
  readonly onFail: (reason: string) => void;
}

class EngineHost implements Backend {
  tier: 't1' | 't2' = 't1';
  readonly mode: 'mt' | 'st';
  private render: RenderHandle | null = null;
  private readonly frames = new Map<number, Entry>();
  private nextId = 1;
  private drawn = false;
  private restarted = false;
  /** WebGPU trapped before its first `drawn`: the restart (and any later one) is on WebGL2. */
  private demoted = false;
  private state: 'booting' | 'ready' | 'restarting' | 'dead' = 'booting';
  private readonly queue: [MainToRender, Transferable[]][] = [];
  private faultOf: (restart: boolean) => string | undefined = () => undefined;
  /** The current worker's sink (from its status on): its input ring (MT) or batch ring (ST). */
  private ring: FrameRing | null = null;
  /** ST: the batch ring, for the worker's `input-ack`. */
  private batch: BatchRing | null = null;
  /** ST: the worker's last reported `INPUT_BAD`. */
  private bad = 0;
  /** The probe build: `inputLog()` calls waiting for the worker's reply. */
  private readonly probeWaits: ((json: string) => void)[] = [];
  /** The probe build: `synth()` calls waiting for their acknowledgement, in order. */
  private readonly synthWaits: { id: number; resolve: (a: SynthAck) => void }[] = [];
  /** The probe build: `chunk()` calls waiting for their answer, in order. */
  private readonly chunkWaits: { id: number; resolve: (c: ChunkInfo | null) => void }[] = [];
  /** The current worker's boot epoch (plan #68 D2 §3.2): 1 at boot, +1 per restart. */
  private epoch = 0;
  /**
   * #611: after a fatal report the worker still runs (its GPU is gone, not its thread): it stays as
   * the page's DSF decoder until it traps.
   */
  private decoder: RenderHandle | null = null;
  /** #611: the current worker's last panic message, and its memory (MT). */
  private panic: string | null = null;
  private memory: WebAssembly.Memory | null = null;
  /** Plan #68 D2: the open decodes, by request. */
  private readonly sessions = new Map<number, Session>();
  /** The probe: `chunks()` calls waiting for the worker's table stats. */
  private readonly statWaits: ((json: string) => void)[] = [];
  /** #69 Part 1: the text resources each worker gets at its start; the faces asked for. */
  text: TextResources | null = null;
  private readonly faces = new Map<string, Promise<Uint8Array | null>>();
  /** The test build's hooks waiting for their reply, by request. */
  private readonly hookWaits = new Map<number, (json: string) => void>();
  private nextHook = 1;
  private readonly port: Port = {
    postMessage: (msg, transfer = []) => {
      if (this.state === 'ready' && this.render !== null)
        this.render.worker.postMessage(msg, transfer);
      else if (this.state !== 'dead') this.queue.push([msg, transfer]);
    },
  };

  constructor(
    private readonly o: EngineOptions,
    private readonly module: WebAssembly.Module,
  ) {
    this.mode = o.mode ?? 'mt';
  }

  private start(fault: string | undefined): RenderHandle {
    const st = this.mode === 'st';
    this.epoch += 1;
    return startRender({
      epoch: this.epoch,
      onDecode: (m) => {
        this.decodeEvent(m);
      },
      module: this.module,
      forceT2: this.o.forceT2 || this.demoted,
      mode: this.mode,
      fault,
      spawnRender: this.o.spawnRender ?? (st ? spawnRenderSt : spawnRender),
      spawnPool: this.o.spawnPool ?? spawnPool,
      timeoutMs: this.o.timeoutMs ?? BOOT_TIMEOUT_MS,
      onEvents: (json) => {
        this.events(json);
      },
      onError: (e) => {
        this.trap(e);
      },
      onPanic: (message) => {
        this.panic ??= message;
      },
      onInputAck: (m) => {
        this.bad = m.bad;
        this.batch?.acked(m.buf, m.depth);
      },
      ...(this.o.probe?.ringStart === undefined ? {} : { ringStart: this.o.probe.ringStart }),
      onProbeInput: (json) => {
        this.probeWaits.shift()?.(json);
      },
      onFaceNeed: (files) => {
        for (const f of files) this.face(f);
      },
      onProbeReply: (req, json) => {
        const w = this.hookWaits.get(req);
        this.hookWaits.delete(req);
        w?.(json);
      },
      onProbeSynth: (m) => {
        const i = this.synthWaits.findIndex((w) => w.id === m.id);
        if (i < 0) return;
        const [w] = this.synthWaits.splice(i, 1);
        w?.resolve(m.ok ? { ok: true, bytes: m.bytes } : { ok: false, bytes: 0, reason: 'alloc' });
      },
      onProbeChunk: (m) => {
        const i = this.chunkWaits.findIndex((w) => w.id === m.id);
        if (i < 0) return;
        const [w] = this.chunkWaits.splice(i, 1);
        w?.resolve(JSON.parse(m.json) as ChunkInfo | null);
      },
    });
  }

  /** A decode message of the worker: credits and results to their session, `chunk-missing` to its frame. */
  private decodeEvent(
    m: Extract<
      RenderToMain,
      { t: 'decode-credit' | 'decoded' | 'decode-failed' | 'chunk-missing' | 'chunk-stats' }
    >,
  ): void {
    switch (m.t) {
      case 'chunk-missing':
        this.frames.get(m.id)?.frame.chunkMissing(m.chunk);
        return;
      case 'chunk-stats':
        this.statWaits.shift()?.(m.json);
        return;
      case 'decode-credit': {
        const s = this.sessions.get(m.req);
        if (s === undefined) return;
        // A replay credits the bytes credited before it again: those are not passed on.
        const skip = Math.min(m.bytes, s.skip);
        s.skip -= skip;
        const n = Math.min(m.bytes - skip, s.posted - s.credited);
        if (n <= 0) return;
        s.credited += n;
        s.credit(n);
        return;
      }
      case 'decoded': {
        const s = this.sessions.get(m.req);
        this.sessions.delete(m.req);
        // The session is gone (aborted while the result was in flight): nobody will hold it.
        if (s === undefined) this.releaseChunk({ chunk: m.chunk, epoch: m.epoch });
        else {
          s.resolve({
            chunk: m.chunk,
            epoch: m.epoch,
            head: m.head,
            ts: m.ts,
            vs: m.vs,
            ...(m.absent === undefined ? {} : { absent: m.absent }),
          });
        }
        return;
      }
      case 'decode-failed': {
        const s = this.sessions.get(m.req);
        this.sessions.delete(m.req);
        if (s === undefined) return;
        if (m.kind === 'error' || m.kind === 'invalid') {
          s.reject(
            Object.assign(new Error(m.message), {
              name: 'DecodeFailed',
              kind: m.kind,
              row: m.row ?? null,
              coverage: m.coverage ?? null,
              planned: m.planned ?? null,
            }),
          );
        } else {
          s.reject(declined(m.kind, m.message));
        }
        return;
      }
    }
  }

  /** Every open decode ends `gone` (no worker will decode them), and the decoder with them. */
  private endSessions(): void {
    const open = [...this.sessions.values()];
    this.sessions.clear();
    for (const s of open) s.reject(declined('gone'));
    if (this.mode === 'mt') this.o.onDecoderLost?.();
  }

  /**
   * The worker that decodes now: the running engine's, or after a fatal report the kept one; null
   * while the engine restarts (the sessions wait for the new worker) and once it is gone.
   */
  private decodeWorker(): WorkerLike | null {
    if (this.state === 'ready') return this.render?.worker ?? null;
    if (this.state === 'dead') return this.decoder?.worker ?? null;
    return null;
  }

  /** #611: each open decode begun again on the new worker with every read it posted. */
  private replaySessions(worker: WorkerLike): void {
    for (const [req, s] of this.sessions) {
      s.skip = s.credited;
      worker.postMessage({ t: 'decode-begin', req } satisfies MainToRender);
      for (const buf of s.reads) {
        const copy = buf.slice(0);
        worker.postMessage({ t: 'decode-chunk', req, buf: copy } satisfies MainToRender, [copy]);
      }
      if (s.ended) worker.postMessage({ t: 'decode-end', req } satisfies MainToRender);
    }
  }

  registerChunk(series: readonly SeriesFrame[], ref: ChunkRef): void {
    register(series, ref);
  }

  releaseChunk(ref: ChunkRef): void {
    this.decodeWorker()?.postMessage({
      t: 'chunk-release',
      chunk: ref.chunk,
      epoch: ref.epoch,
    } satisfies MainToRender);
  }

  openDecode(): DecodeSessionLike {
    // While the engine restarts a session waits for the new worker (#611).
    const open = this.state === 'ready' || this.state === 'restarting' || this.decoder !== null;
    if (this.mode !== 'mt' || !open) throw declined('gone');
    if (this.sessions.size >= MAX_DECODES) throw declined('busy');
    const req = nextReq++;
    let session: Session | null = null;
    const result = new Promise<DecodedMessage>((resolve, reject) => {
      session = {
        credit: () => undefined,
        resolve,
        reject,
        reads: [],
        ended: false,
        posted: 0,
        credited: 0,
        skip: 0,
      };
    });
    // A rejection nobody reads (an aborted session) is not an error.
    result.catch(() => undefined);
    const s = session as Session | null;
    if (s === null) throw declined('gone');
    this.sessions.set(req, s);
    this.decodeWorker()?.postMessage({ t: 'decode-begin', req } satisfies MainToRender);
    const live = (): boolean => this.sessions.get(req) === s;
    return {
      post: (buf) => {
        if (!live()) return;
        // The bytes are kept until the result (a restart posts them again); a copy goes now.
        s.reads.push(buf);
        s.posted += buf.byteLength;
        const w = this.decodeWorker();
        if (w === null) return;
        const copy = buf.slice(0);
        w.postMessage({ t: 'decode-chunk', req, buf: copy } satisfies MainToRender, [copy]);
      },
      end: () => {
        if (!live()) return;
        s.ended = true;
        this.decodeWorker()?.postMessage({ t: 'decode-end', req } satisfies MainToRender);
      },
      abort: () => {
        if (!live()) return;
        this.sessions.delete(req);
        this.decodeWorker()?.postMessage({ t: 'decode-abort', req } satisfies MainToRender);
      },
      onCredit: (cb) => {
        s.credit = cb;
      },
      result,
    };
  }

  async boot(): Promise<void> {
    showStatus(0, this.mode);
    this.faultOf = await bootFaults();
    this.render = this.start(this.faultOf(false));
    const s = await this.render.status;
    if (s === null || !ready(s)) {
      this.render.terminate();
      this.state = 'dead';
      showStatus(4, this.mode);
      const why =
        s === null
          ? this.render.failure()
          : `${String(s.status)}${s.reason === undefined ? '' : ` (${s.reason})`}`;
      throw new Error(`engine status ${why}`);
    }
    this.up(s);
  }

  private up(s: Status): void {
    this.memory = s.memory ?? null;
    this.tier = s.status === 1 ? 't1' : 't2';
    showStatus(s.status, this.mode, s.adapter);
    this.state = 'ready';
    // A new sink for this worker before any `create` is posted.
    this.ring?.close();
    this.batch = null;
    this.bad = 0;
    const worker = this.render?.worker;
    const probe = import.meta.env.VITE_ENGINE_FAULTS === '1' ? this.o.probe : undefined;
    const log = probe === undefined ? {} : { log: true };
    let ring: FrameRing;
    if (this.mode === 'st' || s.memory === undefined) {
      const batch = new BatchRing((buf, len) => {
        worker?.postMessage({ t: 'input-batch', buf, len } satisfies MainToRender, [buf]);
      }, log);
      this.batch = batch;
      ring = batch;
    } else {
      ring = new InputRing(
        s.memory,
        s.cb,
        () => {
          worker?.postMessage({ t: 'input' } satisfies MainToRender);
        },
        log,
      );
    }
    this.ring = ring;
    if (this.mode === 'mt' && worker !== undefined) {
      // A collected DSF array's chunk is released on this worker (it ignores another epoch).
      setReleaser((r) => {
        if (this.decodeWorker() === worker) {
          worker.postMessage({
            t: 'chunk-release',
            chunk: r.chunk,
            epoch: r.epoch,
          } satisfies MainToRender);
        }
      });
    }
    if (probe !== undefined && worker !== undefined) probe.onHost(this.probeHost(ring, worker, s));
    // #69 Part 1 §4.1: the atlases and the UI faces, before any frame (copies: a restart sends
    // them again).
    if (worker !== undefined && this.text !== null) {
      for (const a of this.text.atlases) {
        worker.postMessage({
          t: 'atlas',
          json: a.json,
          pages: [...a.pages],
        } satisfies MainToRender);
      }
      for (const f of this.text.faces) {
        worker.postMessage({ t: 'face', file: f.file, bytes: f.bytes } satisfies MainToRender);
      }
    }
    // The fallback faces this page loaded already (a restart).
    for (const [file, p] of this.faces) {
      void p.then((bytes) => {
        if (bytes !== null && this.render?.worker === worker) {
          worker?.postMessage({ t: 'face', file, bytes } satisfies MainToRender);
        }
      });
    }
    for (const [msg, transfer] of this.queue.splice(0))
      this.render?.worker.postMessage(msg, transfer);
    if (worker !== undefined) this.replaySessions(worker);
  }

  /**
   * A fallback face the worker's text asked for (plan §4.1): fetched once per page, verified like
   * every asset; a face that does not load is reported failed (its clusters draw last-resort
   * boxes) with a console warning.
   */
  private face(file: string): void {
    let p = this.faces.get(file);
    if (p === undefined) {
      const load = this.o.fallbackFace ?? loadFallbackFace;
      p = load(file).then(
        (b) => b,
        (e: unknown) => {
          console.warn(
            `pulsus engine: fallback face ${file}: ${e instanceof Error ? e.message : String(e)}`,
          );
          return null;
        },
      );
      this.faces.set(file, p);
    }
    const worker = this.render?.worker;
    void p.then((bytes) => {
      if (this.render?.worker !== worker || worker === undefined) return;
      worker.postMessage(
        (bytes === null
          ? { t: 'face-failed', file }
          : { t: 'face', file, bytes }) satisfies MainToRender,
      );
    });
  }

  /** The test build's hooks (#69 Part 1 §5): one request to the worker, its JSON reply. */
  hook(msg: (req: number) => MainToRender): Promise<string> {
    const worker = this.render?.worker;
    if (worker === undefined || this.state !== 'ready') return Promise.resolve('null');
    const req = this.nextHook++;
    return new Promise((resolve) => {
      this.hookWaits.set(req, resolve);
      worker.postMessage(msg(req));
    });
  }

  /** The engine frame of a ChartFrame (its `FrameInit.id`), for the test build's hooks. */
  frameOf(frameId: string): WasmFrame | null {
    for (const e of this.frames.values()) if (e.frame.frameId === frameId) return e.frame;
    return null;
  }

  /** What the probe reads of this engine (fault builds only). */
  private probeHost(ring: FrameRing, worker: WorkerLike, s: Status): ProbeHost {
    // MT reads the control block in the shared memory; ST has none to read (its counters are
    // the batch ring's, its `INPUT_BAD` comes with each `input-ack`).
    const i32 = s.memory === undefined ? null : new Int32Array(s.memory.buffer, s.cb, CB_BYTES / 4);
    const word = (off: number): number => (i32 === null ? 0 : Atomics.load(i32, off / 4) >>> 0);
    const batch = this.batch;
    return {
      ring,
      batches: () => ({
        batches: batch?.stats.batches ?? 0,
        inFlightMax: batch?.stats.batchesInFlightMax ?? 0,
      }),
      counters: () => ({ head: word(OFF_INPUT_HEAD), tail: word(OFF_INPUT_TAIL) }),
      overflow: () => (batch === null ? word(OFF_INPUT_OVERFLOW) : batch.stats.overflow),
      idle: () => word(OFF_INPUT_IDLE) === 1,
      bad: () => (batch === null ? word(OFF_INPUT_BAD) : this.bad),
      freeze: (id, seq) => {
        worker.postMessage({ t: 'probe-freeze', id, seq } satisfies MainToRender);
      },
      renew: () => {
        worker.postMessage({ t: 'probe-renew' } satisfies MainToRender);
      },
      unfreeze: (id) => {
        worker.postMessage({ t: 'probe-unfreeze', id } satisfies MainToRender);
      },
      synth: (id, series, points) =>
        new Promise<SynthAck>((resolve) => {
          this.synthWaits.push({ id, resolve });
          worker.postMessage({ t: 'probe-synth', id, series, points } satisfies MainToRender);
        }),
      chunk: (id) =>
        new Promise<ChunkInfo | null>((resolve) => {
          this.chunkWaits.push({ id, resolve });
          worker.postMessage({ t: 'probe-chunk', id } satisfies MainToRender);
        }),
      trap: () => {
        worker.postMessage({ t: 'probe-trap' } satisfies MainToRender);
      },
      chunks: () =>
        new Promise<ChunkStats | null>((resolve) => {
          this.statWaits.push((json) => {
            resolve(JSON.parse(json) as ChunkStats | null);
          });
          worker.postMessage({ t: 'chunk-stats' } satisfies MainToRender);
        }),
      inputLog: () =>
        new Promise<InputRec[]>((resolve) => {
          this.probeWaits.push((json) => {
            resolve(JSON.parse(json) as InputRec[]);
          });
          worker.postMessage({ t: 'probe-input' } satisfies MainToRender);
        }),
    };
  }

  createFrame(
    canvas: OffscreenCanvas,
    init: FrameInit,
    onFail: (reason: string) => void,
  ): WasmFrame {
    const id = this.nextId++;
    const frame = new WasmFrame(
      this.port,
      id,
      canvas,
      init,
      onFail,
      this.mode === 'mt' ? this.epoch : 0,
    );
    this.frames.set(id, { frame, onFail });
    const dispose = frame.dispose.bind(frame);
    frame.dispose = () => {
      if (this.frames.get(id)?.frame === frame) this.frames.delete(id);
      dispose();
    };
    return frame;
  }

  private events(json: string): void {
    let list: RenderEvent[];
    try {
      list = JSON.parse(json) as RenderEvent[];
    } catch {
      return;
    }
    for (const ev of list) {
      if (ev.t === 'fatal') {
        this.fatal(ev.reason, 'decoder');
        return;
      }
      if (ev.t === 'tier') {
        // Later frames bind on the new tier; the old ones fall back (`failed{tier}`).
        this.tier = ev.tier;
        showStatus(ev.status, this.mode, ev.adapter);
        continue;
      }
      if (ev.t === 'drawn') this.drawn = true;
      const frame = this.frames.get(ev.id)?.frame;
      // A disposed frame's events (a late `created` included) are ignored.
      if (ev.t === 'created') {
        if (this.ring !== null) frame?.created(this.ring);
        continue;
      }
      frame?.handle(ev);
    }
  }

  /** An uncaught error in the render worker. */
  private trap(e?: unknown): void {
    if (this.state === 'dead') {
      // The worker kept as the decoder after a fatal report trapped: its decodes end `gone`.
      if (this.decoder !== null) {
        console.error(`pulsus engine: the decoder worker trapped: ${errorMessage(e) ?? 'unknown'}`);
        this.decoder.terminate();
        this.decoder = null;
        setReleaser(null);
        this.endSessions();
      }
      return;
    }
    const reason = failureReason({
      panic: this.panic,
      error: errorMessage(e),
      ...(this.memory === null ? {} : { memoryBytes: this.memory.buffer.byteLength }),
    });
    // While booting the status settles null and `boot` rejects with why: the caller tries the next
    // tier (`bootChain.ts`), so the session is not marked here.
    if (this.state === 'booting') return;
    if (this.state === 'ready' && !this.drawn && !this.restarted && this.tier === 't1') {
      // WebGPU failed on its first frames (a shader, a pipeline, the driver): WebGL2 next, before
      // Canvas 2D (T03 §9.2).
      console.info(
        'pulsus engine: wasm-webgpu failed: a trap before the first frame; trying WebGL2',
      );
      this.demoted = true;
      this.restarting(reason);
      // The frames rebind at once (`onFail('restart')`): they name the tier they will get.
      this.tier = 't2';
      void this.restart();
      return;
    }
    if (!this.drawn || this.restarted || this.state !== 'ready') {
      this.fatal(reason);
      return;
    }
    this.restarting(reason);
    void this.restart();
  }

  /** #611: a restart's reason, logged and marked. */
  private restarting(reason: string): void {
    console.warn(`pulsus engine: restarting after a trap: ${reason}`);
    markFailure('rum:engine_restart', { reason, mode: this.mode, tier: this.tier });
  }

  /** The probe build: a restart or a failure ends every pending `synth()` and `chunk()`. */
  private failSynths(reason: 'restart' | 'fatal'): void {
    for (const w of this.synthWaits.splice(0)) w.resolve({ ok: false, bytes: 0, reason });
    for (const w of this.chunkWaits.splice(0)) w.resolve(null);
  }

  private async restart(): Promise<void> {
    this.restarted = true;
    this.state = 'restarting';
    this.failSynths('restart');
    // #611: the open decodes wait for the new worker, which decodes their reads again (`up`).
    for (const w of this.statWaits.splice(0)) w('null');
    this.render?.terminate();
    this.ring?.close();
    this.ring = null;
    this.batch = null;
    const old = [...this.frames.values()];
    this.frames.clear();
    for (const e of old) e.frame.detach();
    // A new worker: its frames are numbered afresh, and its panics are its own.
    this.nextId = 1;
    this.panic = null;
    this.memory = null;
    this.render = this.start(this.faultOf(true));
    for (const e of old) e.onFail('restart');
    const s = await this.render.status;
    if (this.isDead()) return;
    if (s === null || !ready(s)) {
      this.fatal(
        `restart failed: ${
          s === null
            ? this.render.failure()
            : `status ${String(s.status)}${s.reason === undefined ? '' : ` (${s.reason})`}`
        }`,
      );
      return;
    }
    this.up(s);
  }

  private isDead(): boolean {
    return this.state === 'dead';
  }

  /** The engine ends for the session (#611: `reason` logged and marked `rum:engine_fatal`). */
  private fatal(reason: string, keep: 'decoder' | 'none' = 'none'): void {
    if (this.state === 'dead') return;
    console.error(`pulsus engine: fatal: ${reason}`);
    markFailure('rum:engine_fatal', { reason, mode: this.mode, tier: this.tier });
    this.state = 'dead';
    this.failSynths('fatal');
    for (const w of this.statWaits.splice(0)) w('null');
    this.queue.length = 0;
    if (keep === 'decoder' && this.mode === 'mt' && this.render !== null) {
      // #611: a fatal report comes from a running worker whose GPU is gone: it stays the page's
      // DSF decoder (the decodes in flight finish there, later bodies decode there, by value).
      // Its frames go: their data and chunks are freed there.
      this.decoder = this.render;
      for (const id of this.frames.keys()) {
        this.decoder.worker.postMessage({ t: 'dispose', id } satisfies MainToRender);
      }
    } else {
      this.endSessions();
      setReleaser(null);
      this.render?.terminate();
    }
    this.ring?.close();
    this.ring = null;
    this.batch = null;
    showStatus(4, this.mode);
    this.o.markFailed();
    const all = [...this.frames.values()];
    this.frames.clear();
    for (const e of all) e.onFail('trap');
  }
}

export async function loadBackend(o: EngineOptions): Promise<Backend> {
  // #69 Part 1 §4.1: the text resources load beside the module; a stale atlas or a file that does
  // not load keeps the page on Canvas 2D.
  const text = o.text ?? (o.compile === undefined ? loadText : () => Promise.resolve(null));
  const [module, resources] = await Promise.all([
    (o.compile ?? compileEngine)(o.mode ?? 'mt'),
    text(),
  ]);
  const host = new EngineHost(o, module);
  host.text = resources;
  await host.boot();
  return host;
}

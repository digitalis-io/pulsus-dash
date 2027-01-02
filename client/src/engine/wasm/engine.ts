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
 * result, up to `RETAIN_BYTES` and `RETAIN_READS` (past either, none: a worker lost after that
 * ends it `gone`). A restart begins it again on the new worker, its kept reads first and then the
 * live ones in order, posted while that worker holds fewer than `REPLAY_WINDOW_BYTES` uncredited;
 * credits already passed on are not passed on twice, and a session opened while the engine
 * restarts waits for it. A fatal report (`fatal` from a running worker: its GPU is gone, not its
 * thread) keeps that worker as the page's DSF decoder (its frames disposed there): the decodes in
 * flight finish and later bodies decode there, by value. A trap that ends the engine leaves no
 * engine to decode: the open sessions end `gone` (one JSON retry; accepted, out of #611's scope)
 * and `onDecoderLost` clears the slot. A panic (render or pool worker) or a pool worker's error is
 * a failure of the worker set like a render trap, handled once: every callback carries its
 * worker's boot epoch, and a retired worker's late messages are dropped. Every restart and fatal
 * failure logs and marks (`rum:engine_restart`, `rum:engine_fatal`) only an allowlisted category
 * (`FailureCategory`); a development build also logs the text.
 *
 * The session flag is injected (`markFailed`): this directory imports only `../api` (T03-001).
 */
import { engineReason, type FrameInit, type SeriesFrame } from '../api';
import {
  BOOT_TIMEOUT_MS,
  bootFaults,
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
  /** #611: `cb` runs once when the engine becomes terminal (at once when it already is). */
  onDead(cb: () => void): void;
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

/**
 * The failure categories the console and perf telemetry carry (#611, T05-013): codes only, never a
 * payload, a message or a path (they may hold labels, identifiers or source paths).
 */
export type FailureCategory =
  'panic' | 'oom' | 'error' | 'restore-failed' | 'device-lost:unknown' | 'device-lost:destroyed';

const CATEGORIES: readonly FailureCategory[] = [
  'panic',
  'oom',
  'error',
  'restore-failed',
  'device-lost:unknown',
  'device-lost:destroyed',
];

/** A worker's `fatal` reason as a category: anything not on the allowlist is `error`. */
export function asCategory(reason: unknown): FailureCategory {
  return CATEGORIES.find((c) => c === reason) ?? 'error';
}

/** What a trap report knows: whether the worker posted a panic first, its memory. */
export interface FailureFacts {
  readonly panic: boolean;
  readonly memoryBytes?: number;
}

/** The engine's memory maximum (`--max-memory`, both engines). */
const MAX_MEMORY_BYTES = 2 ** 31;
/** A trap with the memory within this of its maximum is an allocation that failed. */
const OOM_SLACK_BYTES = 64 << 20;

/**
 * Why a worker failed (#611): `panic` when it posted one; else `oom` with the memory at its
 * maximum (an allocation failure aborts without a panic); else `error`.
 */
export function failureCategory(f: FailureFacts): FailureCategory {
  if (f.panic) return 'panic';
  if (f.memoryBytes !== undefined && f.memoryBytes >= MAX_MEMORY_BYTES - OOM_SLACK_BYTES) {
    return 'oom';
  }
  return 'error';
}

/** `rum:engine_restart` or `rum:engine_fatal` (#611): the reason in perf telemetry, every build. */
function markFailure(
  name: 'rum:engine_restart' | 'rum:engine_fatal',
  detail: { reason: FailureCategory; mode: 'mt' | 'st'; tier: 't1' | 't2' },
): void {
  if (typeof performance === 'undefined' || typeof performance.mark !== 'function') return;
  try {
    performance.mark(name, { detail: { ...detail, reason: engineReason(detail.reason) } });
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

/**
 * #611: the reads a session keeps for a replay on a restarted worker, at most: past either bound it
 * keeps none, and a worker lost after that ends it `gone` (one JSON retry).
 */
export const RETAIN_BYTES = 16 << 20;
export const RETAIN_READS = 4096;
/** A replay posts reads while the new worker holds fewer uncredited bytes than this. */
export const REPLAY_WINDOW_BYTES = 8 << 20;

/** An open decode as the host routes it. */
interface Session {
  credit: (bytes: number) => void;
  readonly resolve: (m: DecodedMessage) => void;
  readonly reject: (e: Error) => void;
  /** Reads the current worker has, kept for a replay while `keep`. */
  sent: ArrayBuffer[];
  /** Reads the current worker does not have yet, in order (a replay, or a restart under way). */
  queue: ArrayBuffer[];
  /** Bytes the current worker has and has not credited. */
  inflight: number;
  /** Whether the session still keeps its sent reads for a replay. */
  keep: boolean;
  /** Bytes and reads held here: the queued ones and the kept sent ones (`RETAIN_*` bound both). */
  heldBytes: number;
  heldReads: number;
  ended: boolean;
  /** `decode-end` went to the current worker. */
  endSent: boolean;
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
  if (s === 1 && adapter === '') void nameAdapter(d);
}

/** WebGPU gives the engine no name of its adapter; the browser says whose it is. */
async function nameAdapter(d: DOMStringMap): Promise<void> {
  const gpu = (navigator as { gpu?: GPU }).gpu;
  const a = await gpu?.requestAdapter().catch(() => null);
  // Older browsers have no `info`.
  const info = a?.info;
  const name = [info?.vendor, info?.architecture].filter((x) => x).join(' ');
  // Unless another tier has come meanwhile.
  if (d['dashStatus'] === '1' && d['dashAdapter'] === '') d['dashAdapter'] = name;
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
  /** #611: who to tell when the engine becomes terminal (the routing engine). */
  private readonly deadWaits: (() => void)[] = [];
  /** #611: the current worker posted a panic; its memory (MT). */
  private panic = false;
  private memory: WebAssembly.Memory | null = null;
  /** Plan #68 D2: the open decodes, by request. */
  private readonly sessions = new Map<number, Session>();
  /** The probe: `chunks()` calls waiting for the worker's table stats. */
  private readonly statWaits: ((json: string) => void)[] = [];
  /** #69 Part 1: the text resources each worker gets at its start; the faces asked for. */
  text: TextResources | null = null;
  /** While `boot` waits for the status and the text: fails the boot (#651 r1). */
  private bootFailed: () => void = () => undefined;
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
    // #611: a retired worker's late messages (a credit, a failure, an error) are dropped here.
    const epoch = this.epoch;
    const live = (): boolean => epoch === this.epoch;
    return startRender({
      epoch: this.epoch,
      onDecode: (m) => {
        if (live()) this.decodeEvent(m);
      },
      module: this.module,
      forceT2: this.o.forceT2 || this.demoted,
      mode: this.mode,
      fault,
      spawnRender: this.o.spawnRender ?? (st ? spawnRenderSt : spawnRender),
      spawnPool: this.o.spawnPool ?? spawnPool,
      timeoutMs: this.o.timeoutMs ?? BOOT_TIMEOUT_MS,
      onEvents: (json) => {
        if (live()) this.events(json);
      },
      onError: () => {
        if (live()) this.trap();
      },
      // #611: a panic (render or pool worker) is that worker set's failure, at once: a pool that
      // panics never returns its work, so its decodes would never end.
      onPanic: () => {
        if (!live()) return;
        this.panic = true;
        this.trap();
      },
      onInputAck: (m) => {
        if (!live()) return;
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
        s.inflight = Math.max(0, s.inflight - m.bytes);
        // A replay credits the bytes credited before it again: those are not passed on.
        const skip = Math.min(m.bytes, s.skip);
        s.skip -= skip;
        const n = Math.min(m.bytes - skip, s.posted - s.credited);
        if (n > 0) {
          s.credited += n;
          s.credit(n);
        }
        this.pump(m.req, s);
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

  /**
   * #611: a restart. A session that kept its reads begins again on the new worker (`up`), its
   * reads first, paced by that worker's credits; one that kept none ends `gone`.
   */
  private holdSessions(): void {
    for (const [req, s] of [...this.sessions]) {
      if (!s.keep) {
        this.sessions.delete(req);
        s.reject(declined('gone'));
        continue;
      }
      s.queue = [...s.sent, ...s.queue];
      s.sent = [];
      s.inflight = 0;
      s.endSent = false;
      s.skip = s.credited;
    }
  }

  /** The session holds more than `RETAIN_BYTES` or `RETAIN_READS` (queued and kept together). */
  private overBound(s: Session): boolean {
    return s.heldBytes > RETAIN_BYTES || s.heldReads > RETAIN_READS;
  }

  /** Ends a session `gone` at once and drops what it holds (the caller retries once as JSON). */
  private dropSession(req: number, s: Session): void {
    this.sessions.delete(req);
    s.queue = [];
    s.sent = [];
    s.heldBytes = 0;
    s.heldReads = 0;
    this.decodeWorker()?.postMessage({ t: 'decode-abort', req } satisfies MainToRender);
    s.reject(declined('gone'));
  }

  /** #611: each held session begun on the new worker. */
  private replaySessions(worker: WorkerLike): void {
    for (const [req, s] of this.sessions) {
      worker.postMessage({ t: 'decode-begin', req } satisfies MainToRender);
      this.pump(req, s);
    }
  }

  /**
   * Gives the current worker the session's queued reads, in order, while it holds fewer
   * uncredited bytes than the replay window, then its end.
   */
  private pump(req: number, s: Session): void {
    const w = this.decodeWorker();
    if (w === null) return;
    while (s.queue.length > 0 && (s.inflight === 0 || s.inflight < REPLAY_WINDOW_BYTES)) {
      const buf = s.queue.shift();
      if (buf === undefined) break;
      if (s.keep) s.sent.push(buf);
      else {
        s.heldBytes -= buf.byteLength;
        s.heldReads -= 1;
      }
      s.inflight += buf.byteLength;
      // The kept bytes stay here: a copy goes.
      const copy = s.keep ? buf.slice(0) : buf;
      w.postMessage({ t: 'decode-chunk', req, buf: copy } satisfies MainToRender, [copy]);
    }
    if (s.queue.length === 0 && s.ended && !s.endSent) {
      s.endSent = true;
      w.postMessage({ t: 'decode-end', req } satisfies MainToRender);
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
        sent: [],
        queue: [],
        inflight: 0,
        keep: true,
        heldBytes: 0,
        heldReads: 0,
        ended: false,
        endSent: false,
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
        s.posted += buf.byteLength;
        s.queue.push(buf);
        s.heldBytes += buf.byteLength;
        s.heldReads += 1;
        if (this.overBound(s) && s.keep) {
          // Past the bound nothing more is kept for a replay: a worker lost from now on ends this
          // decode `gone`.
          s.keep = false;
          for (const b of s.sent) {
            s.heldBytes -= b.byteLength;
            s.heldReads -= 1;
          }
          s.sent = [];
        }
        if (this.overBound(s) && this.decodeWorker() === null) {
          // No worker can drain the queue (the engine restarts): the decode ends now, its bytes
          // dropped.
          this.dropSession(req, s);
          return;
        }
        this.pump(req, s);
        if (this.overBound(s)) this.dropSession(req, s);
      },
      end: () => {
        if (!live()) return;
        s.ended = true;
        this.pump(req, s);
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

  /**
   * Starts the render worker and waits for its status and for `text` (#651: the text loads beside
   * the worker's boot, and reaches it in `up` before any frame). A text that fails ends the worker
   * and rejects with the text's error (a stale atlas keeps the page on Canvas 2D, unmarked).
   */
  async boot(text: Promise<TextResources | null>): Promise<void> {
    showStatus(0, this.mode);
    this.faultOf = await bootFaults();
    const render = this.start(this.faultOf(false));
    this.render = render;
    // #651 r1: after its status the worker set may still fail (the pool's start, a pool worker, a
    // panic, a trap) while the text loads: that fails the boot, so the next tier runs. Before the
    // status a failure settles the status itself, as it always did.
    const failed = new Promise<never>((_, reject) => {
      void render.status.then((st) => {
        if (st === null) return;
        this.bootFailed = () => {
          reject(Object.assign(new Error('engine status worker-error'), { name: 'EngineBoot' }));
        };
      });
    });
    // #651 r2: a status that is null or not ready fails the boot at once, whatever the text is
    // doing, so the next tier starts and this worker set ends now.
    const status = render.status.then((st) => {
      if (st === null || !ready(st)) {
        // #611: a category only (`timeout`, `load-timeout`, `worker-error`, or the status number).
        const why = st === null ? render.failure() : String(st.status);
        throw Object.assign(new Error(`engine status ${why}`), { name: 'EngineBoot' });
      }
      return st;
    });
    let s: Status;
    try {
      [s, this.text] = await Promise.race([Promise.all([status, text]), failed]);
    } catch (e) {
      render.terminate();
      this.state = 'dead';
      showStatus(4, this.mode);
      throw e;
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
        () => {
          // #611: no error text in the console.
          console.warn('pulsus engine: fallback face: error');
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

  onDead(cb: () => void): void {
    if (this.state === 'dead') cb();
    else this.deadWaits.push(cb);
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
    // #611: a request of a worker that is no longer the current, ready one settles at once (no
    // waiter a replacement's reply could answer).
    const live = (): boolean => this.state === 'ready' && this.render?.worker === worker;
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
        !live()
          ? Promise.resolve<SynthAck>({ ok: false, bytes: 0, reason: 'restart' })
          : new Promise<SynthAck>((resolve) => {
              this.synthWaits.push({ id, resolve });
              worker.postMessage({ t: 'probe-synth', id, series, points } satisfies MainToRender);
            }),
      chunk: (id) =>
        !live()
          ? Promise.resolve(null)
          : new Promise<ChunkInfo | null>((resolve) => {
              this.chunkWaits.push({ id, resolve });
              worker.postMessage({ t: 'probe-chunk', id } satisfies MainToRender);
            }),
      trap: () => {
        worker.postMessage({ t: 'probe-trap' } satisfies MainToRender);
      },
      chunks: () =>
        !live()
          ? Promise.resolve(null)
          : new Promise<ChunkStats | null>((resolve) => {
              this.statWaits.push((json) => {
                resolve(JSON.parse(json) as ChunkStats | null);
              });
              worker.postMessage({ t: 'chunk-stats' } satisfies MainToRender);
            }),
      inputLog: () =>
        !live()
          ? Promise.resolve([])
          : new Promise<InputRec[]>((resolve) => {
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
        this.fatal(asCategory(ev.reason), 'decoder');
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
  private trap(): void {
    const reason = failureCategory({
      panic: this.panic,
      ...(this.memory === null ? {} : { memoryBytes: this.memory.buffer.byteLength }),
    });
    if (this.state === 'dead') {
      // The worker kept as the decoder after a fatal report failed (its render or a pool worker):
      // its decodes end `gone`, once.
      if (this.decoder !== null) {
        console.error(`pulsus engine: the decoder failed: ${engineReason(reason)}`);
        this.decoder.terminate();
        this.decoder = null;
        setReleaser(null);
        this.endSessions();
      }
      return;
    }
    // While booting the status settles null and `boot` rejects with why: the caller tries the next
    // tier (`bootChain.ts`), so the session is not marked here. A failure after a ready status
    // (the text still loading, #651) rejects the boot the same way.
    if (this.state === 'booting') {
      this.bootFailed();
      return;
    }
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
  private restarting(reason: FailureCategory): void {
    console.warn(`pulsus engine: restarting after a trap: ${engineReason(reason)}`);
    markFailure('rum:engine_restart', { reason, mode: this.mode, tier: this.tier });
  }

  /**
   * The probe build: a restart or a failure ends every pending `synth()`, `chunk()`,
   * `inputLog()` (no records) and test hook (`null`), so a replacement's reply never answers a
   * retired worker's request (#611).
   */
  private failSynths(reason: 'restart' | 'fatal'): void {
    for (const w of this.synthWaits.splice(0)) w.resolve({ ok: false, bytes: 0, reason });
    for (const w of this.chunkWaits.splice(0)) w.resolve(null);
    for (const w of this.probeWaits.splice(0)) w('[]');
    const hooks = [...this.hookWaits.values()];
    this.hookWaits.clear();
    for (const w of hooks) w('null');
  }

  private async restart(): Promise<void> {
    this.restarted = true;
    this.state = 'restarting';
    this.failSynths('restart');
    // #611: the open decodes wait for the new worker, which decodes their reads again (`up`).
    this.holdSessions();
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
    this.panic = false;
    this.memory = null;
    let handle: RenderHandle;
    try {
      handle = this.start(this.faultOf(true));
    } catch {
      // The replacement did not start (a worker factory or its boot post threw; `startRender`
      // ended what it had made): the held decodes end `gone` and the frames fall back.
      this.render = null;
      this.fatal('restore-failed');
      for (const e of old) e.onFail('trap');
      return;
    }
    this.render = handle;
    for (const e of old) e.onFail('restart');
    const s = await this.render.status;
    if (this.isDead()) return;
    if (s === null || !ready(s)) {
      this.fatal('error');
      return;
    }
    this.up(s);
  }

  private isDead(): boolean {
    return this.state === 'dead';
  }

  /** The engine ends for the session (#611: `reason` logged and marked `rum:engine_fatal`). */
  private fatal(reason: FailureCategory, keep: 'decoder' | 'none' = 'none'): void {
    if (this.state === 'dead') return;
    console.error(`pulsus engine: fatal: ${engineReason(reason)}`);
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
    // #611: routing learns it even with no frame mounted, so later frames go to Canvas 2D.
    for (const cb of this.deadWaits.splice(0)) cb();
  }
}

export async function loadBackend(o: EngineOptions): Promise<Backend> {
  // #69 Part 1 §4.1: the text resources load beside the module; a stale atlas or a file that does
  // not load keeps the page on Canvas 2D. #651: the render worker starts as soon as the module is
  // compiled, beside the text load, rather than after it; the text still reaches the worker before
  // any frame. A text that fails first rejects at once, as before.
  const load = o.text ?? (o.compile === undefined ? loadText : () => Promise.resolve(null));
  const text = load();
  const textFailed = text.then(() => new Promise<never>(() => undefined));
  const module = await Promise.race([(o.compile ?? compileEngine)(o.mode ?? 'mt'), textFailed]);
  const host = new EngineHost(o, module);
  await host.boot(text);
  return host;
}

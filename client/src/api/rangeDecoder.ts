/**
 * The range decoder slot (plan #68 D2 §3.3, §4.1, §4.4). `engine/index.ts` fills it when an MT
 * engine boots and clears it when the engine dies; `HttpApi.queryRange` asks for DSF only while it
 * is filled. The API layer imports nothing from `engine/`: the engine side gives `streamDecoder` a
 * session factory, and this module reads the body and applies the backpressure.
 */
import type { SeriesFrame } from '../data/frames';

/** The DSF media type, and the `Accept` of a range request with a decoder. */
export const DSF_TYPE = 'application/vnd.pulsus.dash-stream';
export const DSF_ACCEPT = `${DSF_TYPE};v=1, application/json;q=0.1`;
/** Main pauses reading at or above this many posted, unconsumed bytes; not a cap. */
export const PAUSE_THRESHOLD_BYTES = 8 << 20;
/** B3's `max_chunk`: a read above it is never posted. */
export const MAX_CHUNK = 128 << 20;
/** DSF decodes in flight per worker (`DecodeService::MAX_IN_FLIGHT`). */
export const MAX_IN_FLIGHT = 2;
/**
 * Bytes of DSF bodies read while they wait for a decode slot, across all waiting bodies. A body
 * whose next read would take the total over this holds that read and stops reading until there is
 * room or it gets its slot (#609); it is never declined for it.
 */
export const MAX_QUEUED_BYTES = 32 << 20;

/** A `coverage/1` row as the worker posts it. */
export interface WireCoverage {
  readonly truncated: boolean;
  readonly truncation_reason: string | null;
  readonly warnings: readonly string[];
  readonly infos: readonly string[];
  readonly upstream_query_ids: readonly string[];
  readonly read_cache: number | null;
  readonly read_cache_through: number | null;
  readonly data_end: number | null;
}

/** An `error/1` row as the worker posts it. */
export interface WireErrorRow {
  readonly code: number;
  readonly http_status: number;
  readonly message: string;
  readonly position: number | null;
  readonly retry_after_ms: number | null;
  readonly suggestion: string | null;
}

/** The `decoded` message's head. */
export interface DecodedHead {
  readonly startMs: number;
  readonly endMs: number;
  readonly stepMs: number;
  /** `dash.planned`, as sent. */
  readonly planned: string | null;
  readonly coverage: WireCoverage | null;
  readonly series: readonly { readonly key: string; readonly labels: Record<string, string> }[];
}

/** A decoded range: the chunk's table id and epoch, the head, the shared `ts`, full-grid `vs`. */
export interface DecodedRange {
  readonly chunk: number;
  readonly epoch: number;
  readonly head: DecodedHead;
  readonly ts: Float64Array;
  readonly vs: readonly Float64Array[];
  /** Per series: 1 where the validity bitmap marks the slot null; null when none is (#304 §A.3). */
  readonly absent?: readonly (Uint8Array | null)[];
}

export interface RangeDecoder {
  decode(body: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<DecodedRange>;
  /** The result's series array is the chunk's (by identity, `chunkRefs`). */
  register(series: readonly SeriesFrame[], m: DecodedRange): void;
  /** A decoded chunk no array will hold (the result was refused or abandoned): free it now. */
  release(m: DecodedRange): void;
}

export type DeclineReason = 'limit' | 'ids' | 'busy' | 'gone';

/** The engine declined the body: one JSON retry (`invalid` is not a decline). */
export class EngineDeclined extends Error {
  readonly reason: DeclineReason;

  constructor(reason: DeclineReason, message = `the engine declined the body (${reason})`) {
    super(message);
    this.name = 'EngineDeclined';
    this.reason = reason;
  }
}

/** The body failed: an `error/1` row (`error`), or a malformed or invalid body (`invalid`). */
export class DecodeFailed extends Error {
  readonly kind: 'error' | 'invalid';
  readonly row: WireErrorRow | null;
  readonly coverage: WireCoverage | null;
  readonly planned: string | null;

  constructor(
    kind: 'error' | 'invalid',
    message: string,
    o: {
      row?: WireErrorRow | null;
      coverage?: WireCoverage | null;
      planned?: string | null;
    } = {},
  ) {
    super(message);
    this.name = 'DecodeFailed';
    this.kind = kind;
    this.row = o.row ?? null;
    this.coverage = o.coverage ?? null;
    this.planned = o.planned ?? null;
  }
}

/** One decode on the engine: the reads go in order, credits come back. */
export interface DecodeSession {
  /** One read's exact bytes (transferred). */
  post(buf: ArrayBuffer): void;
  end(): void;
  abort(): void;
  onCredit(cb: (bytes: number) => void): void;
  /** Rejects with an `EngineDeclined`- or `DecodeFailed`-shaped error (`name`). */
  readonly result: Promise<DecodedRange>;
}

/** Decodes the decoder saw: begun, done, failed (the probe's `decodes()`). */
export interface DecodeStats {
  begun: number;
  done: number;
  failed: number;
  /** Aborted by the request's signal (a superseded query, T04-013). */
  aborted: number;
  /** `HttpApi` retried a declined body as JSON. */
  retried: number;
  /** `retried` by decline reason (#556: `busy` is a full decode queue, or no decode of our own). */
  retriedBy: Record<DeclineReason, number>;
  /** Bodies that waited for a decode slot (both engine decodes were open). */
  queued: number;
  /** Waiting bodies that paused reading at the queue's byte bound until there was room (#609). */
  paused: number;
  /** Body bytes the engine's pool reported consumed (`decode-credit`). */
  credited: number;
}

export const decodeStats: DecodeStats = {
  begun: 0,
  done: 0,
  failed: 0,
  aborted: 0,
  retried: 0,
  retriedBy: { limit: 0, ids: 0, busy: 0, gone: 0 },
  queued: 0,
  paused: 0,
  credited: 0,
};

let slot: RangeDecoder | null = null;

export function setRangeDecoder(d: RangeDecoder | null): void {
  slot = d;
}

export function rangeDecoder(): RangeDecoder | null {
  return slot;
}

/** A session error as `EngineDeclined` or `DecodeFailed` (the engine side throws plain errors). */
function normalised(e: unknown): unknown {
  if (e instanceof EngineDeclined || e instanceof DecodeFailed) return e;
  if (typeof e !== 'object' || e === null) return e;
  const o = e as {
    name?: unknown;
    reason?: unknown;
    kind?: unknown;
    message?: unknown;
    row?: unknown;
    coverage?: unknown;
    planned?: unknown;
  };
  const message = typeof o.message === 'string' ? o.message : '';
  if (o.name === 'EngineDeclined') {
    const r = o.reason;
    const reason: DeclineReason = r === 'limit' || r === 'ids' || r === 'busy' ? r : 'gone';
    return new EngineDeclined(reason, message === '' ? undefined : message);
  }
  if (o.name === 'DecodeFailed') {
    return new DecodeFailed(o.kind === 'error' ? 'error' : 'invalid', message, {
      row: (o.row ?? null) as WireErrorRow | null,
      coverage: (o.coverage ?? null) as WireCoverage | null,
      planned: typeof o.planned === 'string' ? o.planned : null,
    });
  }
  return e;
}

/** The signal's abort reason (an `AbortError` when none was given). */
function abortReason(signal: AbortSignal): Error {
  const r: unknown = signal.reason;
  return r instanceof Error ? r : new DOMException('The operation was aborted.', 'AbortError');
}

/** A body waiting for a decode slot (#556): woken when a slot may be free or its state changed. */
interface Waiter {
  notify: () => void;
}

/** The waiting body's reads, handed to the decode when it gets a slot. */
interface Buffered {
  /** Settles once the read in flight when the body left the queue is in `pending`. */
  readonly fill: Promise<void>;
  readonly pending: Uint8Array[];
  readonly st: { ended: boolean; failed: boolean; error: unknown };
}

const noop = (): void => undefined;

/** `open` declined with `busy` (every engine decode slot is taken). */
function isBusy(e: unknown): boolean {
  const n = normalised(e);
  return n instanceof EngineDeclined && n.reason === 'busy';
}

/**
 * A decoder over `open`'s sessions (§4.4): each read of `body` is posted whole as its exact bytes
 * (the view's own buffer when it spans it, else a copy); a read over `MAX_CHUNK` is never posted
 * (`limit`). Reading pauses while the posted bytes not yet credited are at or above
 * `PAUSE_THRESHOLD_BYTES` and resumes on the credit that brings them under it. An abort, a
 * decline or a failure cancels the reader and aborts the session. `open` throwing `gone` leaves
 * the body unread.
 *
 * #556: a body `open` declines `busy` while this decoder has decodes open waits for a slot, first
 * come first served, and is read into memory meanwhile. The waiting bodies' bytes are bounded by
 * `maxQueuedBytes` (default `MAX_QUEUED_BYTES`). #609: one waiting body reads at a time; the body
 * whose read would cross the bound holds that one read, and with it the read turn, until another
 * waiting body frees bytes or it gets its slot, then decodes everything it read. So the waiting
 * bodies hold at most the bound plus one read, and the bound never sends a body back as JSON (the
 * server's work is kept). A read over `MAX_CHUNK` while waiting is declined `limit` at once. An
 * abort leaves the queue, frees its bytes and drops a held read. A body is
 * declined `busy` at once only when the decoder has no decode of its own open (no slot will free
 * for it). When a decode ends the first waiting body opens its session and posts what it read.
 */
export function streamDecoder(
  open: () => DecodeSession,
  register: RangeDecoder['register'],
  release: RangeDecoder['release'],
  limits: { readonly maxQueuedBytes?: number } = {},
): RangeDecoder {
  const maxQueued = limits.maxQueuedBytes ?? MAX_QUEUED_BYTES;
  /** This decoder's sessions open on the engine. */
  let active = 0;
  /** Bytes the waiting bodies have read. */
  let queuedBytes = 0;
  /** The waiting bodies, in arrival order. */
  const waiting: Waiter[] = [];
  /**
   * The waiting body whose read is in flight or held at the bound (#609): one at a time, so the
   * waiting bodies never hold more than the bound plus one read.
   */
  let reading: Waiter | null = null;
  /** Waiting bodies' readers: woken when bytes are freed, the read turn is free, or a body leaves. */
  const roomWaits = new Set<() => void>();
  const roomFreed = (): void => {
    const all = [...roomWaits];
    roomWaits.clear();
    for (const w of all) w();
  };
  const roomWait = (): Promise<void> =>
    new Promise<void>((r) => {
      roomWaits.add(r);
    });
  /** The first waiting body may take a slot: wake it. */
  const pump = (): void => {
    if (active < MAX_IN_FLIGHT) waiting[0]?.notify();
  };

  /** Waits in the queue for a session, reading `reader` meanwhile; throws (reader cancelled) on leave. */
  async function queued(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    signal: AbortSignal | undefined,
  ): Promise<{ s: DecodeSession; buffered: Buffered }> {
    decodeStats.queued++;
    const me: Waiter = { notify: noop };
    waiting.push(me);
    const pending: Uint8Array[] = [];
    const st = { ended: false, failed: false, error: undefined as unknown };
    const q = { in: true, bytes: 0, limit: false, paused: false };
    // A function, not the field: the body may leave the queue while a read is awaited.
    const inQueue = (): boolean => q.in;
    const onAbort = (): void => {
      me.notify();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    /** Gives up the read turn (if this body has it) and wakes the others. */
    const release = (): void => {
      if (reading !== me) return;
      reading = null;
      roomFreed();
    };
    /**
     * Takes one read into `pending`. A read over `MAX_CHUNK` is declined `limit` at once. At the
     * byte bound the read is held, with the read turn, until there is room or the body leaves.
     */
    const admit = async (v: Uint8Array): Promise<void> => {
      if (inQueue() && v.byteLength > MAX_CHUNK) {
        q.limit = true;
        return;
      }
      while (inQueue() && queuedBytes + v.byteLength > maxQueued) {
        if (!q.paused) decodeStats.paused++;
        q.paused = true;
        // Reading stops here (the connection's flow control holds the rest of the body).
        await roomWait();
      }
      if (inQueue()) {
        queuedBytes += v.byteLength;
        q.bytes += v.byteLength;
      }
      pending.push(v);
    };
    const fill = (async () => {
      try {
        while (q.in && !st.ended && !st.failed && !q.limit) {
          // One waiting body reads at a time (#609).
          while (inQueue() && reading !== null && reading !== me) await roomWait();
          if (!inQueue()) break;
          reading = me;
          let r: ReadableStreamReadResult<Uint8Array>;
          try {
            r = await reader.read();
          } catch (e) {
            st.failed = true;
            st.error = e;
            me.notify();
            return;
          }
          if (r.done) st.ended = true;
          else await admit(r.value);
          release();
          me.notify();
        }
      } finally {
        release();
      }
    })();
    const leave = (): void => {
      q.in = false;
      const i = waiting.indexOf(me);
      if (i >= 0) waiting.splice(i, 1);
      queuedBytes -= q.bytes;
      q.bytes = 0;
      signal?.removeEventListener('abort', onAbort);
      // A read still in flight is no longer the queue's: it goes to this body's own decode.
      if (reading === me) reading = null;
      // Its bytes are free, and a read it held at the bound goes to `pending` (or is dropped).
      roomFreed();
    };
    const out = (e: unknown): unknown => {
      leave();
      void reader.cancel().catch(noop);
      pump();
      return e;
    };
    for (;;) {
      if (signal?.aborted === true) {
        decodeStats.aborted++;
        throw out(abortReason(signal));
      }
      if (st.failed && pending.length === 0) throw out(st.error);
      if (q.limit) throw out(new EngineDeclined('limit', 'a read over max_chunk'));
      if (waiting[0] === me) {
        let s: DecodeSession | null = null;
        try {
          s = open();
        } catch (e) {
          // Still busy with a decode of ours open: the next one to end wakes this body again.
          if (!isBusy(e) || active === 0) throw out(normalised(e));
        }
        if (s !== null) {
          active++;
          leave();
          pump();
          return { s, buffered: { fill, pending, st } };
        }
      }
      await new Promise<void>((r) => {
        me.notify = r;
      });
    }
  }

  return {
    async decode(body, signal) {
      if (signal?.aborted === true) throw abortReason(signal);
      let s: DecodeSession | null = null;
      if (waiting.length === 0) {
        try {
          s = open();
        } catch (e) {
          if (!isBusy(e) || active === 0) {
            void body.cancel().catch(noop);
            throw normalised(e);
          }
        }
      }
      if (s !== null) active++;
      const reader = body.getReader();
      let buffered: Buffered | null = null;
      if (s === null) ({ s, buffered } = await queued(reader, signal));
      const session = s;
      try {
        return await run(session, reader, buffered, signal);
      } finally {
        active--;
        pump();
      }
    },
    register,
    release,
  };

  /** One decode on `s`: the buffered reads first, then the rest of `reader`. */
  async function run(
    s: DecodeSession,
    reader: ReadableStreamDefaultReader<Uint8Array>,
    buffered: Buffered | null,
    signal: AbortSignal | undefined,
  ): Promise<DecodedRange> {
    decodeStats.begun++;
    let outstanding = 0;
    let wake: () => void = () => undefined;
    // Set by the result's rejection (a failure, a decline) while the loop reads or waits.
    const state = { failed: false };
    const failed = (): boolean => state.failed;
    const cancel = (): void => {
      void reader.cancel().catch(noop);
    };
    s.onCredit((n) => {
      outstanding -= n;
      decodeStats.credited += n;
      if (outstanding < PAUSE_THRESHOLD_BYTES) wake();
    });
    s.result.catch(() => {
      state.failed = true;
      cancel();
      wake();
    });
    const onAbort = (): void => {
      cancel();
      wake();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const aborted = (): boolean => signal?.aborted === true;
    let from = buffered;
    const next = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
      if (from !== null) {
        // What the body read while it waited goes at once; only then the read still in flight.
        let v = from.pending.shift();
        if (v === undefined) {
          await from.fill;
          v = from.pending.shift();
        }
        if (v !== undefined) return { done: false, value: v };
        if (from.st.failed) throw from.st.error;
        if (from.st.ended) return { done: true, value: undefined };
        from = null;
      }
      return reader.read();
    };
    try {
      for (;;) {
        while (outstanding >= PAUSE_THRESHOLD_BYTES && !aborted() && !failed()) {
          await new Promise<void>((r) => {
            wake = r;
          });
        }
        if (aborted() || failed()) break;
        let r: ReadableStreamReadResult<Uint8Array>;
        try {
          r = await next();
        } catch (e) {
          if (aborted() || failed()) break;
          throw e;
        }
        if (r.done) {
          s.end();
          break;
        }
        const v = r.value;
        if (v.byteLength > MAX_CHUNK) throw new EngineDeclined('limit', 'a read over max_chunk');
        const whole = v.byteOffset === 0 && v.byteLength === v.buffer.byteLength;
        const buf = (whole ? v.buffer : v.slice().buffer) as ArrayBuffer;
        outstanding += v.byteLength;
        s.post(buf);
      }
      if (aborted() && signal !== undefined) throw abortReason(signal);
      const m = await new Promise<DecodedRange>((resolve, reject) => {
        const stop = (): void => {
          if (signal !== undefined) reject(abortReason(signal));
        };
        signal?.addEventListener('abort', stop, { once: true });
        s.result.then(resolve, reject).finally(() => {
          signal?.removeEventListener('abort', stop);
        });
      });
      decodeStats.done++;
      return m;
    } catch (e) {
      s.abort();
      cancel();
      // A result that arrived anyway (an abort racing the last read) is never registered.
      void s.result.then(release, noop);
      if (aborted() && signal !== undefined) {
        decodeStats.aborted++;
        throw abortReason(signal);
      }
      decodeStats.failed++;
      throw normalised(e);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

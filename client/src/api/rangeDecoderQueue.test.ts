/**
 * #556: a DSF body the engine cannot take yet (both decode slots open) waits for a slot instead of
 * being declined `busy`. #609: at the queue's byte bound a waiting body pauses reading until there
 * is room, and is never sent again as JSON.
 */
import createClient from 'openapi-fetch';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { paths } from './gen/schema';
import { HttpApi } from './HttpApi';
import {
  EngineDeclined,
  MAX_CHUNK,
  MAX_IN_FLIGHT,
  MAX_QUEUED_BYTES,
  decodeStats,
  setRangeDecoder,
  streamDecoder,
  type DecodedRange,
  type DecodeSession,
  type RangeDecoder,
} from './rangeDecoder';
import { decodedMessage, routeJson } from '../test/dsfFixtures';
import type { RangeRequest } from './types';

const DSF_CT = 'application/vnd.pulsus.dash-stream;v=1';
const KiB = 1 << 10;

function declined(reason: 'busy' | 'gone'): Error {
  return Object.assign(new Error(reason), { name: 'EngineDeclined', reason });
}

/** One decode on the fake engine: credits each read at once, settles when the test says so. */
class FakeSession implements DecodeSession {
  readonly posts: number[] = [];
  ended = false;
  aborted = false;
  private credit: (n: number) => void = () => undefined;
  private settle: { ok: (m: DecodedRange) => void; no: (e: unknown) => void } = {
    ok: () => undefined,
    no: () => undefined,
  };
  readonly result: Promise<DecodedRange>;

  constructor(private readonly free: () => void) {
    this.result = new Promise((ok, no) => {
      this.settle = { ok, no };
    });
    this.result.catch(() => undefined);
  }
  post(buf: ArrayBuffer): void {
    this.posts.push(buf.byteLength);
    queueMicrotask(() => {
      this.credit(buf.byteLength);
    });
  }
  end(): void {
    this.ended = true;
  }
  abort(): void {
    this.aborted = true;
    this.free();
  }
  onCredit(cb: (bytes: number) => void): void {
    this.credit = cb;
  }
  /** The engine frees the slot before the result settles (as `EngineHost.decodeEvent` does). */
  finish(m: DecodedRange): void {
    this.free();
    this.settle.ok(m);
  }
  fail(e: Error): void {
    this.free();
    this.settle.no(e);
  }
}

/** The MT engine's slot rule: a third open decode is declined `busy`. */
class FakeEngine {
  readonly sessions: FakeSession[] = [];
  open = 0;
  peak = 0;
  dead = false;

  session(): DecodeSession {
    if (this.dead) throw declined('gone');
    if (this.open >= MAX_IN_FLIGHT) throw declined('busy');
    this.open++;
    this.peak = Math.max(this.peak, this.open);
    let freed = false;
    const s = new FakeSession(() => {
      if (freed) return;
      freed = true;
      this.open--;
    });
    this.sessions.push(s);
    return s;
  }

  decoder(maxQueuedBytes?: number): RangeDecoder {
    return streamDecoder(
      () => this.session(),
      () => undefined,
      () => undefined,
      maxQueuedBytes === undefined ? {} : { maxQueuedBytes },
    );
  }

  /** Finishes every open, fully read session, in order. */
  finishEnded(m: (i: number) => DecodedRange): void {
    this.sessions.forEach((s, i) => {
      if (s.ended && !s.aborted) s.finish(m(i));
    });
  }
}

/**
 * A body of `reads` (bytes each); `cancelled()` once its reader was cancelled. `open`: after the
 * reads it stays open (more to come) instead of closing, so a cancel reaches it.
 */
function body(
  reads: readonly number[],
  open = false,
): {
  stream: ReadableStream<Uint8Array>;
  cancelled: () => boolean;
  /** Reads the stream has produced (a pull past the last read counts too). */
  pulled: () => number;
} {
  let i = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        const n = reads[i++];
        if (n !== undefined) c.enqueue(new Uint8Array(n));
        else if (open) return new Promise<void>(() => undefined);
        else c.close();
        return undefined;
      },
      cancel() {
        cancelled = true;
      },
    },
    // No read ahead: a pull is a read the decoder asked for.
    { highWaterMark: 0 },
  );
  return { stream, cancelled: () => cancelled, pulled: () => i };
}

const msg = (i: number): DecodedRange => ({ ...decodedMessage('two-series'), chunk: i + 1 });

async function settled(p: Promise<unknown>): Promise<unknown> {
  try {
    return await p;
  } catch (e) {
    return e;
  }
}

describe('range decoder queue (#556)', () => {
  afterEach(() => {
    setRangeDecoder(null);
  });

  it('the queue bound is 32 MiB', () => {
    expect(MAX_QUEUED_BYTES).toBe(32 << 20);
  });

  it('queue: five bodies together all decode, two at a time, none declined', async () => {
    const e = new FakeEngine();
    const d = e.decoder();
    const bodies = [0, 1, 2, 3, 4].map((i) => body([4 * KiB, (i + 1) * KiB]));
    const out = bodies.map((b) => settled(d.decode(b.stream)));
    for (const n of [2, 4, 5]) {
      await vi.waitFor(() => {
        expect(e.sessions).toHaveLength(n);
        for (const s of e.sessions) expect(s.ended).toBe(true);
      });
      e.finishEnded((i) => msg(i));
    }
    const results = await Promise.all(out);
    for (const r of results) expect(r).not.toBeInstanceOf(Error);
    expect(results.map((r) => (r as DecodedRange).chunk).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(e.peak).toBe(MAX_IN_FLIGHT);
    // Each queued body is posted whole, in its read order, once it has a slot.
    expect(e.sessions.map((s) => s.posts)).toEqual(
      expect.arrayContaining([0, 1, 2, 3, 4].map((i) => [4 * KiB, (i + 1) * KiB])),
    );
  });

  it('queue: past the byte bound a body pauses reading, then decodes once there is room (#609)', async () => {
    const e = new FakeEngine();
    const d = e.decoder(10 * KiB);
    const held = [body([KiB]), body([KiB])].map((b) => d.decode(b.stream));
    await vi.waitFor(() => {
      expect(e.sessions).toHaveLength(2);
    });
    const paused = decodeStats.paused;
    const third = body([6 * KiB]);
    const fourth = body([6 * KiB, 2 * KiB]);
    const p3 = settled(d.decode(third.stream));
    const p4 = settled(d.decode(fourth.stream));
    // The fourth body's first read would cross the bound: it holds that read and reads no more.
    await vi.waitFor(() => {
      expect(decodeStats.paused).toBe(paused + 1);
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(fourth.pulled()).toBe(1);
    expect(fourth.cancelled()).toBe(false);
    // Slots free: the third body leaves the queue (freeing its bytes), then the fourth decodes.
    await vi.waitFor(() => {
      for (const s of e.sessions) expect(s.ended).toBe(true);
    });
    e.finishEnded((i) => msg(i));
    await Promise.all(held);
    await vi.waitFor(() => {
      expect(e.sessions).toHaveLength(4);
      for (const s of e.sessions) expect(s.ended).toBe(true);
    });
    e.finishEnded((i) => msg(i));
    const r3 = await p3;
    const r4 = await p4;
    expect(r3).not.toBeInstanceOf(Error);
    expect(r4).not.toBeInstanceOf(Error);
    expect((r4 as DecodedRange).chunk).toBe(4);
    // Every byte it read reaches the engine, in order.
    expect(e.sessions[3]?.posts).toEqual([6 * KiB, 2 * KiB]);
    expect(fourth.cancelled()).toBe(false);
  });

  it('queue: one read over the whole bound waits for a slot and decodes (#609)', async () => {
    const e = new FakeEngine();
    const d = e.decoder(4 * KiB);
    const held = [body([KiB]), body([KiB])].map((b) => d.decode(b.stream));
    await vi.waitFor(() => {
      expect(e.sessions).toHaveLength(2);
    });
    const big = body([8 * KiB, KiB]);
    const p = settled(d.decode(big.stream));
    await new Promise((r) => setTimeout(r, 10));
    expect(big.pulled()).toBe(1);
    await vi.waitFor(() => {
      for (const s of e.sessions) expect(s.ended).toBe(true);
    });
    e.finishEnded((i) => msg(i));
    await Promise.all(held);
    await vi.waitFor(() => {
      expect(e.sessions).toHaveLength(3);
      expect(e.sessions[2]?.ended).toBe(true);
    });
    e.sessions[2]?.finish(msg(2));
    expect(((await p) as DecodedRange).chunk).toBe(3);
    expect(e.sessions[2]?.posts).toEqual([8 * KiB, KiB]);
  });

  it('queue: an abort while paused at the bound leaves the queue and cancels the reader (#609)', async () => {
    const e = new FakeEngine();
    const d = e.decoder(10 * KiB);
    const held = [body([KiB]), body([KiB])].map((b) => d.decode(b.stream));
    await vi.waitFor(() => {
      expect(e.sessions).toHaveLength(2);
    });
    const third = body([8 * KiB]);
    const p3 = settled(d.decode(third.stream));
    const ctrl = new AbortController();
    const fourth = body([6 * KiB, KiB], true);
    const p4 = settled(d.decode(fourth.stream, ctrl.signal));
    await new Promise((r) => setTimeout(r, 10));
    expect(fourth.pulled()).toBe(1);
    ctrl.abort();
    expect((await p4) as { name?: string }).toHaveProperty('name', 'AbortError');
    expect(fourth.cancelled()).toBe(true);
    await vi.waitFor(() => {
      for (const s of e.sessions) expect(s.ended).toBe(true);
    });
    e.finishEnded((i) => msg(i));
    await Promise.all(held);
    await vi.waitFor(() => {
      expect(e.sessions).toHaveLength(3);
      expect(e.sessions[2]?.ended).toBe(true);
    });
    e.sessions[2]?.finish(msg(2));
    expect(((await p3) as DecodedRange).chunk).toBe(3);
  });

  it('queue: several paused bodies hold at most the bound plus one read, then all decode in order (#609)', async () => {
    const e = new FakeEngine();
    const d = e.decoder(10 * KiB);
    const held = [body([KiB]), body([KiB])].map((b) => d.decode(b.stream));
    await vi.waitFor(() => {
      expect(e.sessions).toHaveLength(2);
    });
    const waiting = [0, 1, 2, 3].map(() => body([6 * KiB, 6 * KiB]));
    const out = waiting.map((b) => settled(d.decode(b.stream)));
    await new Promise((r) => setTimeout(r, 20));
    // Bytes read from the waiting bodies, none posted yet: the bound plus one read.
    const retained = waiting.reduce((n, b) => n + Math.min(b.pulled(), 2) * 6 * KiB, 0);
    expect(retained).toBeLessThanOrEqual(10 * KiB + 6 * KiB);
    for (const b of waiting) expect(b.cancelled()).toBe(false);
    // Slots free two at a time; every waiting body decodes, in arrival order.
    for (const n of [2, 4, 6]) {
      await vi.waitFor(() => {
        expect(e.sessions).toHaveLength(n);
        for (const s of e.sessions) expect(s.ended).toBe(true);
      });
      e.finishEnded((i) => msg(i));
    }
    await Promise.all(held);
    const results = await Promise.all(out);
    expect(results.map((r) => (r as DecodedRange).chunk)).toEqual([3, 4, 5, 6]);
    for (const s of e.sessions.slice(2)) expect(s.posts).toEqual([6 * KiB, 6 * KiB]);
  });

  it('queue: a body that pauses twice is counted once (#609)', async () => {
    const e = new FakeEngine();
    const d = e.decoder(10 * KiB);
    const held = [body([KiB]), body([KiB])].map((b) => d.decode(b.stream));
    await vi.waitFor(() => {
      expect(e.sessions).toHaveLength(2);
    });
    const paused = decodeStats.paused;
    const third = body([8 * KiB]);
    const fourth = body([6 * KiB, 6 * KiB, KiB]);
    const p3 = settled(d.decode(third.stream));
    const p4 = settled(d.decode(fourth.stream));
    await vi.waitFor(() => {
      expect(decodeStats.paused).toBe(paused + 1);
    });
    // One slot frees: the third body leaves (its 8 KiB free); the fourth admits 6 KiB and pauses
    // again on its next 6 KiB.
    await vi.waitFor(() => {
      for (const s of e.sessions) expect(s.ended).toBe(true);
    });
    e.sessions[0]?.finish(msg(0));
    await vi.waitFor(() => {
      expect(fourth.pulled()).toBe(2);
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(decodeStats.paused).toBe(paused + 1);
    e.sessions[1]?.finish(msg(1));
    await Promise.all(held);
    await vi.waitFor(() => {
      expect(e.sessions).toHaveLength(4);
      for (const s of e.sessions) expect(s.ended).toBe(true);
    });
    e.finishEnded((i) => msg(i));
    expect(((await p3) as DecodedRange).chunk).toBe(3);
    expect(((await p4) as DecodedRange).chunk).toBe(4);
    expect(e.sessions[3]?.posts).toEqual([6 * KiB, 6 * KiB, KiB]);
  });

  it('queue: a read over max_chunk while waiting is declined limit at once (#609)', async () => {
    const e = new FakeEngine();
    const d = e.decoder();
    const held = [body([KiB]), body([KiB])].map((b) => d.decode(b.stream));
    await vi.waitFor(() => {
      expect(e.sessions).toHaveLength(2);
    });
    // A view that claims MAX_CHUNK + 1 bytes (nothing of that size is allocated here).
    const big = { byteLength: MAX_CHUNK + 1, byteOffset: 0, buffer: { byteLength: MAX_CHUNK + 1 } };
    let cancelled = false;
    const stream = new ReadableStream<unknown>({
      pull(c) {
        c.enqueue(big);
      },
      cancel() {
        cancelled = true;
      },
    }) as ReadableStream<Uint8Array>;
    const r = await settled(d.decode(stream));
    expect(r).toBeInstanceOf(EngineDeclined);
    expect((r as EngineDeclined).reason).toBe('limit');
    expect(cancelled).toBe(true);
    // Declined while both slots are still held: it never waited for one.
    expect(e.sessions).toHaveLength(2);
    await vi.waitFor(() => {
      for (const s of e.sessions) expect(s.ended).toBe(true);
    });
    e.finishEnded((i) => msg(i));
    await Promise.all(held);
  });

  it('queue: an abort while queued leaves the queue and frees its bytes', async () => {
    const e = new FakeEngine();
    const d = e.decoder(10 * KiB);
    const held = [body([KiB]), body([KiB])].map((b) => d.decode(b.stream));
    await vi.waitFor(() => {
      expect(e.sessions).toHaveLength(2);
    });
    const ctrl = new AbortController();
    const third = body([6 * KiB], true);
    const p3 = settled(d.decode(third.stream, ctrl.signal));
    // Let the waiting body read (and count) its bytes.
    await new Promise((r) => setTimeout(r, 10));
    ctrl.abort();
    const r3 = await p3;
    expect((r3 as { name?: string }).name).toBe('AbortError');
    expect(third.cancelled()).toBe(true);
    // Its 6 KiB are free again: an 8 KiB body fits under the 10 KiB bound.
    const fourth = body([8 * KiB]);
    const p4 = settled(d.decode(fourth.stream));
    await new Promise((r) => setTimeout(r, 10));
    await vi.waitFor(() => {
      for (const s of e.sessions) expect(s.ended).toBe(true);
    });
    e.finishEnded((i) => msg(i));
    await Promise.all(held);
    await vi.waitFor(() => {
      expect(e.sessions).toHaveLength(3);
      expect(e.sessions[2]?.ended).toBe(true);
    });
    e.sessions[2]?.finish(msg(2));
    expect(((await p4) as DecodedRange).chunk).toBe(3);
    expect(e.sessions[2]?.posts).toEqual([8 * KiB]);
  });

  it('queue: a waiting prefix is posted as soon as a slot frees, while the body stays open', async () => {
    const e = new FakeEngine();
    const d = e.decoder();
    const held = [body([KiB]), body([KiB])].map((b) => d.decode(b.stream));
    await vi.waitFor(() => {
      expect(e.sessions).toHaveLength(2);
    });
    const ctrl = new AbortController();
    const third = body([3 * KiB, 5 * KiB], true);
    const p3 = settled(d.decode(third.stream, ctrl.signal));
    // The waiting body reads its prefix; its next read stays pending (the response paused).
    await new Promise((r) => setTimeout(r, 10));
    await vi.waitFor(() => {
      for (const s of e.sessions) expect(s.ended).toBe(true);
    });
    e.sessions[0]?.finish(msg(0));
    await vi.waitFor(() => {
      expect(e.sessions).toHaveLength(3);
      expect(e.sessions[2]?.posts).toEqual([3 * KiB, 5 * KiB]);
    });
    expect(e.sessions[2]?.ended).toBe(false);
    ctrl.abort();
    expect((await p3) as { name?: string }).toHaveProperty('name', 'AbortError');
    e.sessions[1]?.finish(msg(1));
    await Promise.all(held);
  });

  it('queue: the engine gone while bodies wait declines them gone', async () => {
    const e = new FakeEngine();
    const d = e.decoder();
    const held = [body([KiB]), body([KiB])].map((b) => settled(d.decode(b.stream)));
    await vi.waitFor(() => {
      expect(e.sessions).toHaveLength(2);
    });
    const waiting = [body([KiB]), body([KiB])].map((b) => settled(d.decode(b.stream)));
    e.dead = true;
    for (const s of e.sessions) s.fail(declined('gone'));
    for (const r of [...(await Promise.all(held)), ...(await Promise.all(waiting))]) {
      expect(r).toBeInstanceOf(EngineDeclined);
      expect((r as EngineDeclined).reason).toBe('gone');
    }
  });
});

describe('HttpApi with the decode queue (#556)', () => {
  afterEach(() => {
    setRangeDecoder(null);
  });

  it('queue: more range answers than decode slots are never refetched as JSON', async () => {
    const e = new FakeEngine();
    setRangeDecoder(e.decoder());
    const requests: Request[] = [];
    const client = createClient<paths>({
      baseUrl: 'http://localhost',
      fetch: (req: Request) => {
        requests.push(req);
        if (!(req.headers.get('Accept') ?? '').includes('dash-stream')) {
          return Promise.resolve(
            new Response(routeJson('two-series'), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        return Promise.resolve(
          new Response(body([2 * KiB]).stream, {
            status: 200,
            headers: { 'Content-Type': DSF_CT },
          }),
        );
      },
    });
    const a = new HttpApi(client);
    const R: RangeRequest = { query: 'up', fromMs: 1, toMs: 2, widthPx: 3 };
    vi.spyOn(Date, 'now').mockReturnValue(1_795_093_200_000);
    const out = Array.from({ length: 6 }, () => settled(a.queryRange('demo', R)));
    for (const n of [2, 4, 6]) {
      await vi.waitFor(() => {
        expect(e.sessions).toHaveLength(n);
        for (const s of e.sessions) expect(s.ended).toBe(true);
      });
      e.finishEnded((i) => msg(i));
    }
    const results = await Promise.all(out);
    for (const r of results) expect(r).not.toBeInstanceOf(Error);
    expect(requests).toHaveLength(6);
    for (const r of requests) expect(r.headers.get('Accept')).toContain('dash-stream');
    vi.restoreAllMocks();
  });

  it('busy: a body at the queue bound is decoded, with no second request (#609)', async () => {
    const e = new FakeEngine();
    setRangeDecoder(e.decoder(4 * KiB));
    const mark = vi.spyOn(performance, 'mark');
    const requests: Request[] = [];
    const client = createClient<paths>({
      baseUrl: 'http://localhost',
      fetch: (req: Request) => {
        requests.push(req);
        return Promise.resolve(
          new Response(body([2 * KiB, 2 * KiB, 2 * KiB]).stream, {
            status: 200,
            headers: { 'Content-Type': DSF_CT },
          }),
        );
      },
    });
    const a = new HttpApi(client);
    const R: RangeRequest = { query: 'up', fromMs: 1, toMs: 2, widthPx: 3 };
    vi.spyOn(Date, 'now').mockReturnValue(1_795_093_200_000);
    const busy = decodeStats.retriedBy.busy;
    const out = Array.from({ length: 6 }, () => settled(a.queryRange('demo', R)));
    for (const n of [2, 4, 6]) {
      await vi.waitFor(() => {
        expect(e.sessions).toHaveLength(n);
        for (const s of e.sessions) expect(s.ended).toBe(true);
      });
      e.finishEnded((i) => msg(i));
    }
    const results = await Promise.all(out);
    for (const r of results) expect(r).not.toBeInstanceOf(Error);
    expect(requests).toHaveLength(6);
    for (const r of requests) expect(r.headers.get('Accept')).toContain('dash-stream');
    for (const s of e.sessions) expect(s.posts).toEqual([2 * KiB, 2 * KiB, 2 * KiB]);
    expect(decodeStats.retriedBy.busy).toBe(busy);
    expect(mark.mock.calls.filter((c) => c[0] === 'rum:dsf_declined')).toEqual([]);
    vi.restoreAllMocks();
  });
});

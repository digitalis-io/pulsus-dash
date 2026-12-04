/**
 * #611: why the engine failed, and DSF answers across its death. Every restart and fatal failure
 * logs and marks only an allowlisted category; a pool worker's panic or error fails the worker set
 * once; a retired worker's late messages are dropped; a session keeps its reads (within bounds) and
 * a restart replays them, paced by the new worker's credits; a fatal report keeps the worker as
 * the DSF decoder; a trap that ends the engine ends the decodes `gone` (accepted: no engine is left
 * to decode).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  canvases,
  flush,
  page,
  installEngineHost,
  type FakeWorker,
  type PageOptions,
} from '../../test/engineHostKit';
import {
  asCategory,
  failureCategory,
  REPLAY_WINDOW_BYTES,
  RETAIN_READS,
  type Backend,
  type DecodeSessionLike,
} from './engine';

installEngineHost();

const MiB = 1 << 20;
/** Strings no console line or mark may carry (T05-013): a label, a credential, a source path. */
const SENTINELS = ['SENTINEL_LABEL_job=checkout', 'SENTINEL_TOKEN_s3cr3t', '/src/SENTINEL/path.rs'];
const leaky = `boom ${SENTINELS.join(' ')}`;

const marks = (name: string): unknown[] =>
  performance.getEntriesByName(name).map((e) => (e as PerformanceMark).detail as unknown);

/** A console spy's calls. */
interface Spy {
  readonly mock: { readonly calls: readonly (readonly unknown[])[] };
}

/** Every console line and mark detail so far, as text. */
function outputs(spies: readonly Spy[]): string {
  const lines = spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(' ')));
  const m = [...marks('rum:engine_restart'), ...marks('rum:engine_fatal')].map((d) =>
    JSON.stringify(d),
  );
  return [...lines, ...m].join('\n');
}

function quietConsole(): Spy[] {
  return (['error', 'warn', 'info', 'debug', 'log'] as const).map((k) =>
    vi.spyOn(console, k).mockImplementation(() => undefined),
  );
}

const head = { startMs: 0, endMs: 0, stepMs: 1, planned: null, coverage: null, series: [] };
const decoded = (req: number, chunk: number, epoch = 1) => ({
  t: 'decoded',
  req,
  chunk,
  epoch,
  head,
  ts: new Float64Array(1),
  vs: [],
});

const chunks = (w: FakeWorker | undefined, req: number): number[] =>
  (w?.sent ?? [])
    .filter((m) => m.t === 'decode-chunk' && m['req'] === req)
    .map((m) => (m['buf'] as ArrayBuffer).byteLength);

interface Decoding {
  readonly p: Awaited<ReturnType<typeof page>>;
  readonly b: Backend;
  readonly s: DecodeSessionLike;
  readonly req: number;
  readonly credits: number[];
}

/** A page with an open decode on its first worker. */
async function decoding(o: PageOptions = {}, status = 1): Promise<Decoding> {
  const { markSessionFailed } = await import('../failFlag');
  const p = await page(markSessionFailed, status, o);
  const b = await p.backend();
  const s = b.openDecode();
  const credits: number[] = [];
  s.onCredit((n) => credits.push(n));
  const req = (p.render[0]?.sent.find((m) => m.t === 'decode-begin')?.['req'] ?? 0) as number;
  return { p, b, s, req, credits };
}

beforeEach(() => {
  performance.clearMarks();
});

describe('failure categories (#611, T05-013)', () => {
  it('a panic, out of memory at the bound, else error; a worker reason outside the allowlist is error', () => {
    expect(failureCategory({ panic: true })).toBe('panic');
    expect(failureCategory({ panic: false, memoryBytes: 2 ** 31 })).toBe('oom');
    expect(failureCategory({ panic: false, memoryBytes: 512 * MiB })).toBe('error');
    expect(failureCategory({ panic: false })).toBe('error');
    for (const c of ['device-lost:unknown', 'device-lost:destroyed', 'restore-failed', 'panic']) {
      expect(asCategory(c)).toBe(c);
    }
    expect(asCategory(`device-lost: ${leaky}`)).toBe('error');
    expect(asCategory(undefined)).toBe('error');
  });

  it.each(['test', 'development', 'production'])(
    'in %s mode a trap and a restart log and mark the category only; no payload reaches either',
    async (mode) => {
      vi.stubEnv('MODE', mode);
      vi.stubEnv('DEV', mode === 'development');
      const spies = quietConsole();
      const { markSessionFailed } = await import('../failFlag');
      const p = await page(markSessionFailed);
      p.render[0]?.drawn(1);
      p.render[0]?.trap(leaky);
      await flush();
      expect(marks('rum:engine_restart')).toEqual([{ reason: 'error', mode: 'mt', tier: 't1' }]);
      expect(spies[1]?.mock.calls.map((c) => String(c[0]))).toContain(
        'pulsus engine: restarting after a trap: error',
      );
      p.render[1]?.status();
      await flush();
      p.render[1]?.drawn(1);
      p.render[1]?.message({ t: 'panic' });
      p.render[1]?.trap(leaky);
      await flush();
      expect(marks('rum:engine_fatal')).toEqual([{ reason: 'panic', mode: 'mt', tier: 't1' }]);
      const out = outputs(spies);
      for (const x of SENTINELS) expect(out).not.toContain(x);
      vi.unstubAllEnvs();
    },
  );

  it.each(['test', 'development'])(
    'in %s mode a fatal report carries its allowlisted category; any other reason is error, unseen',
    async (mode) => {
      vi.stubEnv('MODE', mode);
      vi.stubEnv('DEV', mode === 'development');
      const spies = quietConsole();
      const { markSessionFailed } = await import('../failFlag');
      const p = await page(markSessionFailed);
      p.render[0]?.message({
        t: 'events',
        json: JSON.stringify([{ t: 'fatal', reason: 'device-lost:destroyed' }]),
      });
      await flush();
      expect(console.error).toHaveBeenCalledWith('pulsus engine: fatal: device-lost:destroyed');
      expect(marks('rum:engine_fatal')).toEqual([
        { reason: 'device-lost:destroyed', mode: 'mt', tier: 't1' },
      ]);
      const q = await page(markSessionFailed);
      q.render[0]?.message({
        t: 'events',
        json: JSON.stringify([{ t: 'fatal', reason: `device-lost: ${leaky}` }]),
      });
      await flush();
      expect(marks('rum:engine_fatal').at(-1)).toEqual({ reason: 'error', mode: 'mt', tier: 't1' });
      const out = outputs(spies);
      for (const x of SENTINELS) expect(out).not.toContain(x);
      vi.unstubAllEnvs();
    },
  );

  it('a failed restore keeps its own category', async () => {
    quietConsole();
    const { markSessionFailed } = await import('../failFlag');
    const p = await page(markSessionFailed);
    p.render[0]?.message({
      t: 'events',
      json: JSON.stringify([{ t: 'fatal', reason: 'restore-failed' }]),
    });
    await flush();
    expect(marks('rum:engine_fatal')).toEqual([
      { reason: 'restore-failed', mode: 'mt', tier: 't1' },
    ]);
  });
});

describe('pool worker failures (#611)', () => {
  it('a pool panic during a decode restarts the engine once; the decode replays and settles', async () => {
    quietConsole();
    const { p, s, req } = await decoding();
    s.post(new Uint8Array([1, 2, 3]).buffer);
    s.end();
    p.render[0]?.drawn(1);
    const pool = p.pools[0];
    pool?.message({ t: 'panic' });
    // The pool's own trap and the render worker's late error are the same failure.
    pool?.emit('error', { message: leaky });
    p.render[0]?.trap();
    await flush();
    expect(p.render).toHaveLength(2);
    expect(marks('rum:engine_restart')).toEqual([{ reason: 'panic', mode: 'mt', tier: 't1' }]);
    p.render[1]?.status();
    await flush();
    expect(chunks(p.render[1], req)).toEqual([3]);
    p.render[1]?.message(decoded(req, 4, 2));
    await expect(s.result).resolves.toMatchObject({ chunk: 4, epoch: 2 });
  });

  it('a pool error with nothing drawn on WebGL2 ends the engine: the decode settles gone, once', async () => {
    quietConsole();
    const lost = vi.fn();
    const { p, s } = await decoding({ onDecoderLost: lost }, 2);
    p.pools[0]?.message({ t: 'pool-error' });
    p.pools[0]?.emit('error', { message: leaky });
    await flush();
    await expect(s.result).rejects.toMatchObject({ name: 'EngineDeclined', reason: 'gone' });
    expect(lost).toHaveBeenCalledTimes(1);
    expect(marks('rum:engine_fatal')).toHaveLength(1);
  });

  it('the kept decoder’s pool failing ends its decodes gone, once', async () => {
    quietConsole();
    const lost = vi.fn();
    const { p, s } = await decoding({ onDecoderLost: lost });
    p.render[0]?.message({
      t: 'events',
      json: JSON.stringify([{ t: 'fatal', reason: 'device-lost:unknown' }]),
    });
    await flush();
    p.pools[0]?.message({ t: 'panic' });
    p.pools[0]?.emit('error', { message: 'unreachable' });
    await flush();
    await expect(s.result).rejects.toMatchObject({ reason: 'gone' });
    expect(p.render[0]?.terminated).toBe(true);
    expect(lost).toHaveBeenCalledTimes(1);
  });
});

describe('a retired worker (#611)', () => {
  it('its late credit and decode-failed change nothing on the replacement', async () => {
    quietConsole();
    const { p, s, req, credits } = await decoding();
    s.post(new Uint8Array(10).buffer);
    p.render[0]?.drawn(1);
    p.render[0]?.trap();
    await flush();
    p.render[1]?.status();
    await flush();
    const old = p.render[0];
    old?.message({ t: 'decode-credit', req, bytes: 10 });
    old?.message({ t: 'decode-failed', req, kind: 'invalid', message: 'late' });
    old?.trap();
    await flush();
    expect(credits).toEqual([]);
    expect(p.render).toHaveLength(2);
    p.render[1]?.message({ t: 'decode-credit', req, bytes: 10 });
    expect(credits).toEqual([10]);
    p.render[1]?.message(decoded(req, 1, 2));
    await expect(s.result).resolves.toMatchObject({ chunk: 1 });
  });
});

describe('kept reads and the replay (#611)', () => {
  it('a long PING stream keeps no reads past the bound; a restart then ends it gone', async () => {
    quietConsole();
    const { p, s, req } = await decoding();
    const n = RETAIN_READS + 904;
    for (let i = 0; i < n; i++) s.post(new Uint8Array(1).buffer);
    // Every read went to the worker as it came.
    expect(chunks(p.render[0], req)).toHaveLength(n);
    p.render[0]?.drawn(1);
    p.render[0]?.trap();
    await flush();
    await expect(s.result).rejects.toMatchObject({ reason: 'gone' });
    p.render[1]?.status();
    await flush();
    expect(chunks(p.render[1], req)).toEqual([]);
  });

  it('a restart after 12 MiB were credited replays paced by the new worker, live reads behind', async () => {
    quietConsole();
    const { p, s, req, credits } = await decoding();
    for (let i = 0; i < 3; i++) s.post(new ArrayBuffer(4 * MiB));
    p.render[0]?.message({ t: 'decode-credit', req, bytes: 12 * MiB });
    expect(credits).toEqual([12 * MiB]);
    p.render[0]?.drawn(1);
    p.render[0]?.trap();
    await flush();
    const w2 = p.render[1];
    w2?.status();
    await flush();
    // The window: two reads (8 MiB) until the new worker credits.
    expect(REPLAY_WINDOW_BYTES).toBe(8 * MiB);
    expect(chunks(w2, req)).toEqual([4 * MiB, 4 * MiB]);
    s.post(new ArrayBuffer(MiB));
    s.end();
    expect(chunks(w2, req)).toHaveLength(2);
    w2?.message({ t: 'decode-credit', req, bytes: 4 * MiB });
    expect(chunks(w2, req)).toEqual([4 * MiB, 4 * MiB, 4 * MiB]);
    w2?.message({ t: 'decode-credit', req, bytes: 8 * MiB });
    expect(chunks(w2, req)).toEqual([4 * MiB, 4 * MiB, 4 * MiB, MiB]);
    expect(w2?.sent.filter((m) => m.t === 'decode-end')).toHaveLength(1);
    // The replayed bytes were credited before: only the live read's credit goes on.
    expect(credits).toEqual([12 * MiB]);
    w2?.message({ t: 'decode-credit', req, bytes: MiB });
    expect(credits).toEqual([12 * MiB, MiB]);
    w2?.message(decoded(req, 3, 2));
    await expect(s.result).resolves.toMatchObject({ chunk: 3 });
  });
});

describe('the decoder across an engine death (#611)', () => {
  it('a fatal report keeps the worker as the decoder: the decode in flight resolves', async () => {
    quietConsole();
    const lost = vi.fn();
    const { p, b, s, req } = await decoding({ onDecoderLost: lost });
    s.post(new Uint8Array([1, 2, 3, 4]).buffer);
    s.end();
    const w1 = p.render[0];
    w1?.drawn(1);
    w1?.message({
      t: 'events',
      json: JSON.stringify([{ t: 'fatal', reason: 'device-lost:unknown' }]),
    });
    await flush();
    expect(canvases(p.host).at(-1)?.dataset['engine']).toBe('canvas2d');
    expect(w1?.terminated).toBe(false);
    expect(lost).not.toHaveBeenCalled();
    w1?.message(decoded(req, 5));
    await expect(s.result).resolves.toMatchObject({ chunk: 5, epoch: 1 });
    // Later bodies decode there too, and a collected array's chunk is released there.
    const s2 = b.openDecode();
    expect(w1?.sent.filter((m) => m.t === 'decode-begin')).toHaveLength(2);
    s2.abort();
    b.releaseChunk({ chunk: 5, epoch: 1 });
    expect(w1?.sent.filter((m) => m.t === 'chunk-release')).toEqual([
      { t: 'chunk-release', chunk: 5, epoch: 1 },
    ]);
    w1?.trap();
    await flush();
    expect(w1?.terminated).toBe(true);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(() => b.openDecode()).toThrow(expect.objectContaining({ reason: 'gone' }));
  });

  it('a trap that ends the engine ends the decodes gone (accepted: no engine is left)', async () => {
    quietConsole();
    const lost = vi.fn();
    const { p, s } = await decoding({ onDecoderLost: lost }, 2);
    s.post(new Uint8Array([1]).buffer);
    s.end();
    // A trap before any draw on WebGL2 is fatal at once.
    p.render[0]?.trap();
    await flush();
    await expect(s.result).rejects.toMatchObject({ name: 'EngineDeclined', reason: 'gone' });
    expect(lost).toHaveBeenCalledTimes(1);
  });
});

describe('kept reads while no worker can drain them (#611 r2)', () => {
  /** A decode open across a restart whose replacement has not reported its status. */
  async function restarting(): Promise<Decoding> {
    const d = await decoding();
    d.s.post(new Uint8Array(4).buffer);
    d.p.render[0]?.drawn(1);
    d.p.render[0]?.trap();
    await flush();
    expect(d.p.render).toHaveLength(2);
    return d;
  }

  const open = (s: DecodeSessionLike): Promise<unknown> =>
    Promise.race([s.result, Promise.resolve('open')]);

  it('past 16 MiB queued and kept, the decode ends gone at once, its bytes dropped', async () => {
    quietConsole();
    const { p, s, req } = await restarting();
    for (let i = 0; i < 15; i++) s.post(new ArrayBuffer(MiB));
    await expect(open(s)).resolves.toBe('open');
    s.post(new ArrayBuffer(MiB));
    await expect(s.result).rejects.toMatchObject({ reason: 'gone' });
    p.render[1]?.status();
    await flush();
    expect(p.render[1]?.sent.filter((m) => m['req'] === req)).toEqual([]);
  });

  it('past 4 096 reads queued and kept, the decode ends gone at once', async () => {
    quietConsole();
    const { p, s, req } = await restarting();
    // One read is kept already (posted before the restart).
    for (let i = 0; i < RETAIN_READS - 1; i++) s.post(new Uint8Array(1).buffer);
    await expect(open(s)).resolves.toBe('open');
    s.post(new Uint8Array(1).buffer);
    await expect(s.result).rejects.toMatchObject({ reason: 'gone' });
    p.render[1]?.status();
    await flush();
    expect(chunks(p.render[1], req)).toEqual([]);
  });
});

describe('a retired handle (#611 r2)', () => {
  it('its late spawn-pool starts no pool; its late probe reply does not answer the replacement', async () => {
    quietConsole();
    const { p, b } = await decoding();
    p.render[0]?.drawn(1);
    p.render[0]?.trap();
    await flush();
    p.render[1]?.status();
    await flush();
    const pools = p.pools.length;
    const old = p.render[0];
    old?.message({ t: 'spawn-pool', ptr: 16 });
    expect(p.pools).toHaveLength(pools);
    let answered: string | null = null;
    void b
      .hook((req) => ({ t: 'probe-device', req }))
      .then((j) => {
        answered = j;
      });
    const req = (p.render[1]?.sent.find((m) => m.t === 'probe-device')?.['req'] ?? 0) as number;
    old?.message({ t: 'probe-reply', req, json: '"old"' });
    await flush();
    expect(answered).toBeNull();
    p.render[1]?.message({ t: 'probe-reply', req, json: '"new"' });
    await flush();
    expect(answered).toBe('"new"');
  });
});

describe('worker startup throws (#611 r2)', () => {
  it('a pool factory that throws fails the worker set through recovery; nothing escapes', async () => {
    quietConsole();
    const lost = vi.fn();
    const { p, s } = await decoding(
      {
        onDecoderLost: lost,
        spawn: {
          pool: (i) => {
            if (i === 1) throw new Error('no pool');
          },
        },
      },
      2,
    );
    // A second pool thread is asked for: its factory throws.
    p.render[0]?.message({ t: 'spawn-pool', ptr: 16 });
    await flush();
    await expect(s.result).rejects.toMatchObject({ reason: 'gone' });
    expect(canvases(p.host).at(-1)?.dataset['engine']).toBe('canvas2d');
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it('a pool whose startup post throws restarts the engine once, after a draw', async () => {
    quietConsole();
    const { p } = await decoding({
      spawn: {
        pool: (i, w) => {
          if (i === 1) w.failPost = true;
        },
      },
    });
    p.render[0]?.drawn(1);
    // A second pool thread is asked for: its startup post throws.
    p.render[0]?.message({ t: 'spawn-pool', ptr: 16 });
    await flush();
    expect(p.render).toHaveLength(2);
    expect(marks('rum:engine_restart')).toEqual([{ reason: 'error', mode: 'mt', tier: 't1' }]);
  });

  it.each(['factory', 'post'])(
    'a replacement whose %s throws: held decodes end gone, frames fall back, restore-failed',
    async (how) => {
      quietConsole();
      const lost = vi.fn();
      const { p, s } = await decoding({
        onDecoderLost: lost,
        spawn: {
          render: (i, w) => {
            if (i !== 1) return;
            if (how === 'factory') throw new Error('no worker');
            w.failPost = true;
          },
        },
      });
      s.post(new Uint8Array(2).buffer);
      p.render[0]?.drawn(1);
      p.render[0]?.trap();
      await flush();
      await expect(s.result).rejects.toMatchObject({ reason: 'gone' });
      expect(lost).toHaveBeenCalledTimes(1);
      expect(canvases(p.host).at(-1)?.dataset['engine']).toBe('canvas2d');
      expect(marks('rum:engine_fatal')).toEqual([
        { reason: 'restore-failed', mode: 'mt', tier: 't1' },
      ]);
      if (how === 'post') expect(p.render[1]?.terminated).toBe(true);
    },
  );
});

/**
 * The restart policy (plan #68 C1 §4.3, T03 §9.2): one restart per page after a draw; a trap
 * before any draw, a second trap or a failed restart sends every engine frame to Canvas 2D and
 * marks the session, so later frames start on Canvas 2D. Part C2a1 (§3.1, §4.1, §4.4, §5 `created
 * gate`, `dispose`, `restart`): every status gets a new input ring on its memory; a frame's
 * records wait for its `created` and are dropped by its dispose.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  canvases,
  D,
  FakeWorker,
  flush,
  KEY,
  MODULE,
  notices,
  page,
  S,
  transferred,
  installEngineHost,
  W,
  type Msg,
  type Page,
} from '../../test/engineHostKit';
import { CB, KIND_CAMERA, KIND_OVERLAY, KIND_RESIZE } from '../../test/ringView';
import { loadBackend, type Backend } from './engine';

installEngineHost();

/** (a) up to the restart: #2 booted with the frame replayed. */
async function restarted(p: Page): Promise<FakeWorker> {
  const [w1] = p.render;
  if (w1 === undefined) throw new Error('no render worker');
  w1.drawn(1);
  w1.trap();
  await flush();
  expect(w1.terminated).toBe(true);
  expect(p.pools.map((w) => w.terminated)).toEqual([true]);
  expect(p.render).toHaveLength(2);
  const w2 = p.render[1];
  if (w2 === undefined) throw new Error('no restart');
  expect(w2.sent[0]).toMatchObject({ t: 'boot', module: MODULE });
  w2.status();
  await flush();
  const after = w2.sent.slice(1);
  // Plan #68 C2c1: the replayed events (none) go too; C2c2: and the replayed selection (none).
  expect(after.map((m) => m.t)).toEqual(['create', 'spec', 'data', 'theme', 'events', 'selection']);
  expect(after[0]).toMatchObject({ t: 'create', id: 1, frameId: 'f1' });
  expect(after[0]?.['canvas']).toBe(transferred()[1]);
  expect(transferred()[1]).not.toBe(transferred()[0]);
  expect(after[3]).toEqual({ t: 'theme', id: 1, theme: 0 });
  expect(after[4]).toEqual({ t: 'events', id: 1, atMs: new Float64Array([]) });
  // A new ring on the new worker's memory: the frame's camera, overlay (plan #68 C2b) and size
  // wait for its `created`.
  expect(w2.ring.head()).toBe(0);
  w2.created(1);
  expect(w2.ring.decode().map((r) => [r.kind, r.frame, r.seq])).toEqual([
    [KIND_CAMERA, 1, 1],
    [KIND_OVERLAY, 1, 2],
    [KIND_RESIZE, 1, 3],
  ]);
  expect(w2.inputs()).toBe(1);
  expect(w1.ring.decode()).toEqual([]);
  const [c1, c2] = canvases(p.host);
  expect(c1?.hasAttribute('data-retired')).toBe(true);
  expect(c2?.dataset['engine']).toBe('wasm-webgpu');
  expect(notices(p.host)).toBe(1);
  return w2;
}

describe('engine restart policy (T03 §9.2)', () => {
  it('(a) a trap after a draw restarts once; a second trap falls back for good', async () => {
    const { markSessionFailed } = await import('../failFlag');
    const p = await page(markSessionFailed);
    const w2 = await restarted(p);
    w2.trap();
    await flush();
    expect(p.render).toHaveLength(2);
    // #69 Part 1 §3.5: the restart's canvas (this frame's own) is removed, not retired.
    const c3 = canvases(p.host).at(-1);
    expect(p.host.querySelectorAll('canvas[data-retired]')).toHaveLength(1);
    expect(c3?.dataset['engine']).toBe('canvas2d');
    expect(p.c2d.createCalls.map((c) => c.canvas)).toEqual([c3]);
    const fr = p.c2d.frames[0];
    expect([fr?.last('setSpec'), fr?.last('setData'), fr?.last('setTimeWindow')]).toEqual([
      [S],
      [D],
      [W],
    ]);
    expect(sessionStorage.getItem(KEY)).toBe('1');
  });

  it('(b) a trap before any draw on WebGL2 falls back without a restart', async () => {
    const { markSessionFailed } = await import('../failFlag');
    const p = await page(markSessionFailed, 2);
    p.render[0]?.trap();
    await flush();
    expect(p.render).toHaveLength(1);
    expect(canvases(p.host)[1]?.dataset['engine']).toBe('canvas2d');
    expect(notices(p.host)).toBe(1);
    expect(sessionStorage.getItem(KEY)).toBe('1');
  });

  it('a trap before any draw on WebGPU restarts once on WebGL2, the frames rebound there', async () => {
    const { markSessionFailed } = await import('../failFlag');
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const p = await page(markSessionFailed, 1);
    p.render[0]?.trap();
    await flush();
    expect(p.render).toHaveLength(2);
    expect(p.render[1]?.sent[0]).toMatchObject({ t: 'boot', forceT2: true });
    p.render[1]?.status(2);
    await flush();
    expect(canvases(p.host).at(-1)?.dataset['engine']).toBe('wasm-webgl2');
    expect(p.c2d.frames).toHaveLength(0);
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it('a restart that does not reach status 1 or 2 falls back', async () => {
    const { markSessionFailed } = await import('../failFlag');
    const p = await page(markSessionFailed);
    p.render[0]?.drawn(1);
    p.render[0]?.trap();
    await flush();
    p.render[1]?.status(4);
    await flush();
    expect(p.c2d.frames).toHaveLength(1);
    expect(sessionStorage.getItem(KEY)).toBe('1');
  });

  it('(c) with a throwing sessionStorage the page still ends the engine', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const { markSessionFailed } = await import('../failFlag');
    const p = await page(markSessionFailed);
    const w2 = await restarted(p);
    w2.trap();
    await flush();
    expect(sessionStorage.getItem(KEY)).toBe(null);
    expect(p.c2d.frames).toHaveLength(1);
    const later = document.createElement('canvas');
    p.host.append(later);
    const f = p.engine.createFrame(later, { timeZone: 'UTC', keyTarget: null });
    f.setSpec(S);
    await flush();
    expect(p.c2d.createCalls.at(-1)?.canvas).toBe(later);
    expect(p.render).toHaveLength(2);
  });

  it('an adapter that WebGPU gave the engine no name of has the vendor and architecture of the browser', async () => {
    const p = await page(() => undefined);
    const tier = (o: object) => {
      const json = JSON.stringify([{ t: 'tier', tier: 't1', status: 1, adapter: '', ...o }]);
      p.render[0]?.message({ t: 'events', json });
    };
    const shown = () => document.documentElement.dataset['dashAdapter'];
    const asked = vi.fn(() =>
      Promise.resolve({ info: { vendor: 'acme', architecture: 'gen-2', description: '' } }),
    );
    vi.stubGlobal('navigator', { gpu: { requestAdapter: asked } });
    try {
      tier({});
      await flush();
      expect(shown()).toBe('acme gen-2');
      // Another tier came before the answer: its own name stays.
      tier({});
      tier({ tier: 't2', status: 2, adapter: 'llvmpipe (LLVM 20)' });
      await flush();
      expect(shown()).toBe('llvmpipe (LLVM 20)');
      asked.mockRejectedValueOnce(new Error('no'));
      tier({});
      await flush();
      expect(shown()).toBe('');
      // An older browser's adapter has no `info`.
      tier({ tier: 't2', status: 2, adapter: 'llvmpipe (LLVM 20)' });
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      asked.mockResolvedValueOnce({} as never);
      tier({});
      await flush();
      await new Promise((r) => setTimeout(r));
      process.off('unhandledRejection', unhandled);
      expect(shown()).toBe('');
      expect(unhandled).not.toHaveBeenCalled();
      expect(asked).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('device loss: a restore on another tier moves the frames to Canvas 2D; later frames use it (review r1 #3)', async () => {
    const { markSessionFailed } = await import('../failFlag');
    const p = await page(markSessionFailed);
    const [w1] = p.render;
    const before = document.documentElement.dataset;
    expect([before['dashStatus'], before['dashAdapter']]).toEqual(['1', 'swiftshader']);
    // T1 lost, only WebGL2 left: the worker reports the new tier and fails the old frames.
    w1?.message({
      t: 'events',
      json: JSON.stringify([
        { t: 'tier', tier: 't2', status: 2, adapter: 'llvmpipe (LLVM 20)' },
        { t: 'failed', id: 1, reason: 'tier' },
      ]),
    });
    await flush();
    // The page's status follows the tier change (review r2 #1).
    const html = document.documentElement.dataset;
    expect([html['dashStatus'], html['dashAdapter']]).toEqual(['2', 'llvmpipe (LLVM 20)']);
    const c2 = canvases(p.host)[1];
    expect(c2?.dataset['engine']).toBe('canvas2d');
    expect(notices(p.host)).toBe(1);
    const fr = p.c2d.frames[0];
    expect([fr?.last('setSpec'), fr?.last('setData'), fr?.last('setTimeWindow')]).toEqual([
      [S],
      [D],
      [W],
    ]);
    expect(p.render).toHaveLength(1);
    expect(sessionStorage.getItem(KEY)).toBe(null);
    // A later line frame binds on the new tier.
    const later = document.createElement('canvas');
    p.host.append(later);
    p.engine.createFrame(later, { timeZone: 'UTC', keyTarget: null }).setSpec(S);
    await flush();
    expect(later.dataset['engine']).toBe('wasm-webgl2');
  });

  it('device loss: a fatal report (repeated loss, failed restore) ends the engine (review r1 #2)', async () => {
    const { markSessionFailed } = await import('../failFlag');
    const p = await page(markSessionFailed);
    p.render[0]?.drawn(1);
    p.render[0]?.message({
      t: 'events',
      json: JSON.stringify([{ t: 'fatal', reason: 'device-lost' }]),
    });
    await flush();
    expect(canvases(p.host)[1]?.dataset['engine']).toBe('canvas2d');
    expect(p.render).toHaveLength(1);
    // #611: the worker runs on as the page's DSF decoder; its frames are disposed there.
    expect(p.render[0]?.terminated).toBe(false);
    expect(p.render[0]?.sent.filter((m) => m.t === 'dispose')).toEqual([{ t: 'dispose', id: 1 }]);
    expect(sessionStorage.getItem(KEY)).toBe('1');
  });
});

const INIT = { timeZone: 'UTC', keyTarget: null } as const;

async function backend(o: { start?: number } = {}): Promise<{ b: Backend; w: FakeWorker }> {
  const render: FakeWorker[] = [];
  const p = loadBackend({
    forceT2: false,
    markFailed: () => undefined,
    compile: () => Promise.resolve(MODULE),
    spawnRender: () => {
      const w = new FakeWorker();
      render.push(w);
      return w;
    },
    spawnPool: () => new FakeWorker(),
    timeoutMs: 10_000,
  });
  await flush();
  const w = render[0];
  if (w === undefined) throw new Error('no render worker');
  if (o.start !== undefined) w.ring.setCounters(o.start);
  w.status();
  return { b: await p, w };
}

const canvas = (): OffscreenCanvas => ({}) as OffscreenCanvas;
const sleep = (ms: number): Promise<void> =>
  new Promise((r) => {
    setTimeout(r, ms);
  });

describe('the input ring and the created gate (plan #68 C2a1)', () => {
  it('a frame’s records wait for its created, then go in call order', async () => {
    for (const start of [0, 0xffff_ff00]) {
      const { b, w } = await backend({ start });
      const frames = Array.from({ length: 300 }, () => b.createFrame(canvas(), INIT, () => {}));
      for (const f of frames) {
        f.setSpec(S);
        f.resize(300, 150, 1);
        f.setCamera({ view: { lo: W.fromMs, hi: W.toMs }, value: null, band: null });
      }
      expect(w.ring.head()).toBe(start);
      expect(w.inputs()).toBe(0);
      w.created(...frames.map((_, i) => i + 1));
      const recs = w.ring.decode();
      expect(recs).toHaveLength(600);
      expect(recs.map((r) => [r.kind, r.frame, r.seq])).toEqual(
        frames.flatMap((_, i) => [
          [KIND_RESIZE, i + 1, 1],
          [KIND_CAMERA, i + 1, 2],
        ]),
      );
      expect(w.inputs()).toBe(1);
      if (start !== 0) expect(w.ring.head()).toBeLessThan(start);
      // (b) After created: at once.
      frames[0]?.setCamera({ view: { lo: 5, hi: 6 }, value: null, band: null });
      expect(w.ring.decode().map((r) => [r.kind, r.frame, r.seq, r.f[0]])).toEqual([
        [KIND_CAMERA, 1, 3, 5],
      ]);
    }
  });

  it('dispose drops held and pending records; a late created or drawn is ignored', async () => {
    const { b, w } = await backend();
    const a = b.createFrame(canvas(), INIT, () => {});
    const z = b.createFrame(canvas(), INIT, () => {});
    const early = b.createFrame(canvas(), INIT, () => {});
    early.resize(300, 150, 1);
    // (a) Disposed before created, (b) its created arrives after.
    early.dispose();
    w.created(1, 2, 3);
    expect(w.ring.decode()).toEqual([]);
    expect(w.sent.filter((m) => m['id'] === 3).map((m) => m.t)).toEqual(['create', 'dispose']);
    // (c) A has a published and a pending record, then is disposed.
    a.resize(300, 150, 1);
    for (let i = 0; i < 1100; i++)
      z.setCamera({ view: { lo: i, hi: i + 1 }, value: null, band: null });
    a.setCamera({ view: { lo: 1, hi: 2 }, value: null, band: null });
    const got = vi.fn();
    a.on('drawn', got);
    a.dispose();
    const first = w.ring.decode();
    expect(first.filter((r) => r.frame === 1).map((r) => r.kind)).toEqual([KIND_RESIZE]);
    await sleep(60);
    expect(w.ring.decode().filter((r) => r.frame === 1)).toEqual([]);
    w.message({
      t: 'events',
      json: JSON.stringify([
        {
          t: 'drawn',
          id: 1,
          ev: { cssWidth: 300, cssHeight: 150, dpr: 1 },
          startMs: 1,
          endMs: 2,
          series: 1,
          seq: 1,
          rseq: 1,
        },
      ]),
    });
    expect(got).not.toHaveBeenCalled();
    expect(w.sent.filter((m) => m['id'] === 1).map((m) => m.t)).toEqual(['create', 'dispose']);
  });
});

/** Plan #68 C2d2: an ST render worker (its own memory; status without `memory`). */
class FakeStWorker extends FakeWorker {
  override status(status = 2): void {
    this.message({ t: 'status', status, adapter: 'llvmpipe', cb: CB });
  }
  batches(): Msg[] {
    return this.sent.filter((m) => m.t === 'input-batch');
  }
}

/** The kinds and frames of an `input-batch`'s records. */
function batchRecords(m: Msg | undefined): [number, number][] {
  if (m === undefined) return [];
  const d = new DataView(m['buf'] as ArrayBuffer, 0, m['len'] as number);
  const out: [number, number][] = [];
  for (let at = 0; at < d.byteLength;) {
    const kind = d.getUint8(at);
    out.push([kind, d.getUint32(at + (kind === KIND_RESIZE ? 36 : 16), true)]);
    at += d.getUint16(at + 2, true);
  }
  return out;
}

const waitFor = async (ok: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !ok(); i++) await sleep(10);
};

describe('the ST backend (plan #68 C2d2 §3.3)', () => {
  it('compiles the ST engine, starts no pool, and sends input in batches acknowledged by the worker', async () => {
    const render: FakeStWorker[] = [];
    const pools: FakeWorker[] = [];
    const compiled: string[] = [];
    const p = loadBackend({
      forceT2: false,
      mode: 'st',
      markFailed: () => undefined,
      compile: (mode) => {
        compiled.push(mode);
        return Promise.resolve(MODULE);
      },
      spawnRender: () => {
        const w = new FakeStWorker();
        render.push(w);
        return w;
      },
      spawnPool: () => {
        const w = new FakeWorker();
        pools.push(w);
        return w;
      },
      timeoutMs: 10_000,
    });
    await flush();
    expect(compiled).toEqual(['st']);
    const w = render[0];
    if (w === undefined) throw new Error('no render worker');
    expect(w.sent[0]).toMatchObject({ t: 'boot', mode: 'st' });
    expect(w.sent[0]).not.toHaveProperty('pool');
    w.status();
    const b = await p;
    expect(document.documentElement.dataset['dashMode']).toBe('st');
    expect(pools).toHaveLength(0);
    const f = b.createFrame(canvas(), INIT, () => {});
    f.resize(300, 150, 1);
    f.setCamera({ view: { lo: 1, hi: 2 }, value: null, band: null });
    w.created(1);
    await waitFor(() => w.batches().length > 0);
    expect(w.batches()).toHaveLength(1);
    expect(batchRecords(w.batches()[0])).toEqual([
      [KIND_RESIZE, 1],
      [KIND_CAMERA, 1],
    ]);
    // No ack: the next camera waits.
    f.setCamera({ view: { lo: 3, hi: 4 }, value: null, band: null });
    await sleep(60);
    expect(w.batches()).toHaveLength(1);
    // The worker's input-ack returns the buffer: the next batch goes.
    w.message({ t: 'input-ack', buf: w.batches()[0]?.['buf'], depth: 1, bad: 0 });
    await waitFor(() => w.batches().length > 1);
    expect(batchRecords(w.batches()[1])).toEqual([[KIND_CAMERA, 1]]);
    // No shared-ring wake-ups in ST.
    expect(w.inputs()).toBe(0);
    expect(pools).toHaveLength(0);

    // A restart (a trap after a draw) builds a new batch ring on the new worker.
    w.drawn(1);
    w.trap();
    await flush();
    const w2 = render[1];
    if (w2 === undefined) throw new Error('no restart');
    expect(w2.sent[0]).toMatchObject({ t: 'boot', mode: 'st' });
    w2.status();
    await flush();
    const g = b.createFrame(canvas(), INIT, () => {});
    g.setCamera({ view: { lo: 5, hi: 6 }, value: null, band: null });
    w2.created(1);
    await waitFor(() => w2.batches().length > 0);
    // The new ring's first batch, though the old ring's batch was never acked.
    expect(batchRecords(w2.batches()[0])).toEqual([[KIND_CAMERA, 1]]);
    expect(pools).toHaveLength(0);
  });

  it('a failed ST boot rejects loadBackend (markOnFailure then marks the session)', async () => {
    const render: FakeStWorker[] = [];
    const p = loadBackend({
      forceT2: false,
      mode: 'st',
      markFailed: () => undefined,
      compile: () => Promise.resolve(MODULE),
      spawnRender: () => {
        const w = new FakeStWorker();
        render.push(w);
        return w;
      },
      spawnPool: () => new FakeWorker(),
      timeoutMs: 10_000,
    });
    await flush();
    render[0]?.status(4);
    await expect(p).rejects.toThrow();
    expect(document.documentElement.dataset['dashStatus']).toBe('4');
  });
});

describe('decode sessions (plan #68 D2, review r1 #2)', () => {
  const head = { startMs: 0, endMs: 0, stepMs: 1, planned: null, coverage: null, series: [] };
  const decoded = (req: number, chunk: number) => ({
    t: 'decoded',
    req,
    chunk,
    epoch: 1,
    head,
    ts: new Float64Array(1),
    vs: [],
  });

  it('a decoded result of an aborted session releases its chunk', async () => {
    const { b, w } = await backend();
    const s = b.openDecode();
    const req = (w.sent.find((m) => m.t === 'decode-begin')?.['req'] ?? 0) as number;
    s.abort();
    w.message(decoded(req, 7));
    expect(w.sent.filter((m) => m.t === 'chunk-release')).toEqual([
      { t: 'chunk-release', chunk: 7, epoch: 1 },
    ]);
  });

  it('a decoded result of an open session resolves it, nothing released', async () => {
    const { b, w } = await backend();
    const s = b.openDecode();
    const req = (w.sent.find((m) => m.t === 'decode-begin')?.['req'] ?? 0) as number;
    w.message(decoded(req, 9));
    await expect(s.result).resolves.toMatchObject({ chunk: 9, epoch: 1 });
    expect(w.sent.filter((m) => m.t === 'chunk-release')).toEqual([]);
    b.releaseChunk({ chunk: 9, epoch: 1 });
    expect(w.sent.filter((m) => m.t === 'chunk-release')).toEqual([
      { t: 'chunk-release', chunk: 9, epoch: 1 },
    ]);
  });
});

/**
 * unit:atlas-font-hash, the boot half (#69 Part 1, plan §4.1, §5; VL-011, ADR-0016): an atlas made
 * from another font than the one the manifest verified keeps the engine off (Canvas 2D) and warns
 * once, naming the font; equal hashes pass; a hashed asset name matches its stem.
 */
import { describe, expect, it, vi } from 'vitest';
import { verifyAtlas, type ManifestFile } from './atlas';
import { startRender } from './boot';

const MONO = 'jetbrains-mono-latin-wght-normal.woff2';
const UI = 'inter-latin-wght-normal.woff2';
const MANIFEST: ManifestFile[] = [
  { path: 'assets/jetbrains-mono-latin-wght-normal-Ab12_x.woff2', sha384: 'mono-hash' },
  { path: 'assets/inter-latin-wght-normal-Zz9.woff2', sha384: 'ui-hash' },
  { path: 'index.html', sha384: 'x' },
];

describe('unit:atlas-font-hash (boot)', () => {
  it('passes when every atlas names its font hash', () => {
    const warned: string[] = [];
    const r = verifyAtlas(
      MANIFEST,
      [
        { file: MONO, sha384: 'mono-hash' },
        { file: UI, sha384: 'ui-hash' },
      ],
      (m) => warned.push(m),
    );
    expect(r).toEqual({ ok: true });
    expect(warned).toEqual([]);
  });

  it('a different font keeps the engine off and warns once, its category only (#611)', () => {
    const warned: string[] = [];
    const warn = (m: string): void => {
      warned.push(m);
    };
    const sources = [
      { file: MONO, sha384: 'another-hash' },
      { file: UI, sha384: 'ui-hash' },
    ];
    expect(verifyAtlas(MANIFEST, sources, warn)).toEqual({ ok: false, file: MONO });
    expect(verifyAtlas(MANIFEST, sources, warn)).toEqual({ ok: false, file: MONO });
    expect(warned).toEqual(['pulsus engine: atlas-stale']);
  });

  it('an unknown lowercase name is never in the warning (#611 r5)', () => {
    const warned: string[] = [];
    const r = verifyAtlas(MANIFEST, [{ file: 'private-tenant-12345', sha384: 'x' }], (m) => {
      warned.push(m);
    });
    expect(r.ok).toBe(false);
    expect(warned).toEqual(['pulsus engine: atlas-stale']);
  });

  it('a font the manifest does not list is stale too', () => {
    const r = verifyAtlas(
      [MANIFEST[2] as ManifestFile],
      [{ file: UI, sha384: 'ui-hash' }],
      () => undefined,
    );
    expect(r).toEqual({ ok: false, file: UI });
  });

  it('without a manifest (a dev server) there is nothing to compare', () => {
    expect(verifyAtlas(null, [{ file: UI, sha384: 'x' }], () => undefined)).toEqual({ ok: true });
  });
});

/** A render worker the test drives: what it was sent, and its messages to main. */
class TimedWorker {
  readonly sent: unknown[] = [];
  private readonly listeners: ((e: unknown) => void)[] = [];
  postMessage(msg: unknown): void {
    this.sent.push(msg);
  }
  terminate(): void {
    // Nothing to end.
  }
  addEventListener(type: 'message' | 'error', cb: (e: unknown) => void): void {
    if (type === 'message') this.listeners.push(cb);
  }
  message(data: unknown): void {
    for (const cb of this.listeners) cb({ data });
  }
}

function render(w: TimedWorker): { status: () => 'pending' | 'null' | number } {
  let settled: 'pending' | 'null' | number = 'pending';
  const h = startRender({
    module: {},
    forceT2: false,
    mode: 'st',
    fault: undefined,
    spawnRender: () => w,
    spawnPool: () => new TimedWorker(),
    timeoutMs: 10_000,
    onEvents: () => undefined,
    onError: () => undefined,
  });
  void h.status.then((s) => {
    settled = s === null ? 'null' : s.status;
  });
  return { status: () => settled };
}

describe('unit:boot-timeout-after-load (slow networks)', () => {
  it('the worker script’s download does not count: the timeout starts at its `loaded`', async () => {
    vi.useFakeTimers();
    try {
      const w = new TimedWorker();
      const r = render(w);
      // The worker's script (and, on a dev server, its module graph) arrives 30 s later.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(r.status()).toBe('pending');
      w.message({ t: 'loaded' });
      await vi.advanceTimersByTimeAsync(9_999);
      expect(r.status()).toBe('pending');
      w.message({ t: 'status', status: 2, adapter: 'x', cb: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(r.status()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('no status within the timeout of `loaded` is still a timeout', async () => {
    vi.useFakeTimers();
    try {
      const w = new TimedWorker();
      const r = render(w);
      w.message({ t: 'loaded' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(r.status()).toBe('null');
    } finally {
      vi.useRealTimers();
    }
  });
});

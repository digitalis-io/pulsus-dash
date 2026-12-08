/**
 * #651 review r1: the failures of the parallel boot.
 *
 * - A worker-set failure after a ready status, while the text still loads, rejects the boot and
 *   ends the worker set, so the boot chain tries the next tier.
 * - An atlas whose font the manifest does not list, lists with another hash, or the build does not
 *   hold is `AtlasStale` (checked before its face is fetched): the chain stops, the session is not
 *   marked.
 * - Every atlas, page and face request carries its manifest SHA-384; a request the browser refuses
 *   fails the load (not as a stale atlas).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeWorker, flush, MODULE } from '../../test/engineHostKit';
import { attemptsFor, bootChain } from '../bootChain';
import { markOnFailure } from '../failFlag';
import { AtlasStale, loadText, type TextResources } from './atlas';
import { loadBackend, type Backend } from './engine';

const ATLAS = import.meta.glob<string>('../../assets/msdf/latin/*', {
  query: '?url',
  import: 'default',
  eager: true,
});
const FONTS = import.meta.glob<string>('../../assets/fonts/*.woff2', {
  query: '?url',
  import: 'default',
  eager: true,
});
const INTER = 'inter-latin-wght-normal.woff2';
const MONO = 'jetbrains-mono-latin-wght-normal.woff2';

const pathOf = (u: string): string => new URL(u, location.href).pathname.slice(1);
const nameOf = (u: string): string => pathOf(u).replace(/^.*\//, '');
/** Each file's hash in the fake manifest. */
const hashOf = (u: string): string => `H-${nameOf(u)}`;

interface Setup {
  /** Leave these fonts out of the manifest. */
  readonly unlisted?: readonly string[];
  /** The atlas JSON names this font hash for `font` instead of the manifest's. */
  readonly staleHash?: string;
  /** The inter atlas names this font file instead. */
  readonly interFont?: string;
  /** No manifest (a dev server). */
  readonly noManifest?: boolean;
  /** Requests whose URL contains this are refused (an integrity mismatch). */
  readonly refuse?: string;
}

/** A fetch that answers at once and records every request's integrity. */
function fakeFetch(s: Setup = {}) {
  const requests: { name: string; integrity: string | undefined }[] = [];
  const files = [...Object.values(ATLAS), ...Object.values(FONTS)]
    .filter((u) => !(s.unlisted ?? []).includes(nameOf(u)))
    .map((u) => ({ path: pathOf(u), sha384: hashOf(u) }));
  const fontHash = (file: string): string => {
    const u = Object.values(FONTS).find((x) => nameOf(x) === file);
    return u === undefined ? 'none' : hashOf(u);
  };
  const json = (font: string, page: string): string =>
    JSON.stringify({
      source: { file: font, sha384: font === MONO && s.staleHash ? s.staleHash : fontHash(font) },
      pages: [{ file: page }],
    });
  const fn = vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/asset-manifest.json')) {
      return Promise.resolve(
        s.noManifest
          ? new Response('{}', { status: 404 })
          : new Response(JSON.stringify({ files }), { status: 200 }),
      );
    }
    const name = nameOf(url);
    requests.push({ name, integrity: init?.integrity });
    if (s.refuse !== undefined && url.includes(s.refuse)) {
      return Promise.reject(new TypeError('integrity mismatch'));
    }
    if (name === 'inter.json') {
      return Promise.resolve(new Response(json(s.interFont ?? INTER, 'inter-0.png')));
    }
    if (name === 'jetbrains-mono.json') {
      return Promise.resolve(new Response(json(MONO, 'jetbrains-mono-0.png')));
    }
    return Promise.resolve(new Response(new Uint8Array([name.length])));
  });
  return { fn: fn as unknown as typeof fetch, requests };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the atlas files carry their manifest hashes (#651 r1 #3)', () => {
  it('every JSON, page and face request has its SHA-384', async () => {
    const f = fakeFetch();
    vi.stubGlobal('fetch', f.fn);
    await loadText();
    const names = f.requests.map((r) => r.name).sort();
    expect(names).toEqual(
      [
        'inter.json',
        'inter-0.png',
        INTER,
        'jetbrains-mono.json',
        'jetbrains-mono-0.png',
        MONO,
      ].sort(),
    );
    for (const r of f.requests) expect(r.integrity).toBe(`sha384-H-${r.name}`);
  });

  it('a refused page fails the load, not as a stale atlas', async () => {
    const f = fakeFetch({ refuse: 'jetbrains-mono-0.png' });
    vi.stubGlobal('fetch', f.fn);
    const e = await loadText().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(AtlasStale);
    const page = f.requests.find((r) => r.name === 'jetbrains-mono-0.png');
    expect(page?.integrity).toBe('sha384-H-jetbrains-mono-0.png');
  });
});

describe('a stale atlas is checked before its face (#651 r1 #2)', () => {
  const cases: [string, Setup][] = [
    ['a font the manifest does not list', { unlisted: [MONO] }],
    ['a font the manifest lists with another hash', { staleHash: 'other' }],
    ['a font the build does not hold', { noManifest: true, interFont: 'gone-font.woff2' }],
  ];

  it.each(cases)('%s: AtlasStale, its face never fetched', async (_, setup) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = fakeFetch(setup);
    vi.stubGlobal('fetch', f.fn);
    const e = await loadText().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AtlasStale);
    const stale = setup.interFont ?? MONO;
    expect(f.requests.map((r) => r.name)).not.toContain(stale);
    // At most once: a font is warned about once per page (`verifyAtlas`), and the cases share it.
    expect(warn.mock.calls.every((c) => c[0] === 'pulsus engine: atlas-stale')).toBe(true);
    expect(warn.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it.each(cases)(
    '%s, through the boot chain: one tier, AtlasStale, the session not marked',
    async (_, setup) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.spyOn(console, 'info').mockImplementation(() => undefined);
      vi.stubGlobal('fetch', fakeFetch(setup).fn);
      const mark = vi.fn();
      const tiers: string[] = [];
      const load = markOnFailure(
        () =>
          bootChain(attemptsFor({ mode: 'mt', forceT2: false }), (a) => {
            tiers.push(`${a.mode}${a.forceT2 ? '-webgl2' : ''}`);
            return loadBackend({
              forceT2: a.forceT2,
              mode: a.mode,
              markFailed: mark,
              compile: () => Promise.resolve(MODULE),
              text: loadText,
              spawnRender: () => {
                const w = new FakeWorker();
                queueMicrotask(() => {
                  w.status();
                });
                return w;
              },
              spawnPool: () => new FakeWorker(),
              timeoutMs: 10_000,
            });
          }),
        mark,
      );
      const e = await load().catch((x: unknown) => x);
      expect(e).toBeInstanceOf(AtlasStale);
      expect(tiers).toEqual(['mt']);
      expect(mark).not.toHaveBeenCalled();
    },
  );
});

describe('a worker-set failure while the text loads (#651 r1 #1)', () => {
  const TEXT: TextResources = { atlases: [], faces: [] };

  function held() {
    let resolve: (t: TextResources) => void = () => undefined;
    const text = new Promise<TextResources>((r) => {
      resolve = r;
    });
    return { text, resolve };
  }

  const failures: [string, (render: FakeWorker, pool: FakeWorker | undefined) => void][] = [
    [
      'the pool fails to start',
      (w) => {
        w.message({ t: 'startup-failed' });
      },
    ],
    ['a pool worker errs', (_, p) => p?.message({ t: 'pool-error' })],
    [
      'the render worker panics',
      (w) => {
        w.message({ t: 'panic' });
      },
    ],
    [
      'the render worker traps',
      (w) => {
        w.trap();
      },
    ],
  ];

  it.each(failures)(
    '%s after a ready status: the boot rejects and ends the worker set',
    async (_, fail) => {
      const render: FakeWorker[] = [];
      const pools: FakeWorker[] = [];
      const { text, resolve } = held();
      const p = loadBackend({
        forceT2: false,
        markFailed: () => undefined,
        compile: () => Promise.resolve(MODULE),
        text: () => text,
        spawnRender: () => {
          const w = new FakeWorker();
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
      const caught = p.catch((e: unknown) => e);
      await flush();
      const w = render[0];
      if (w === undefined) throw new Error('no render worker');
      w.status();
      await flush();
      fail(w, pools[0]);
      resolve(TEXT);
      const e = await caught;
      expect(e).toBeInstanceOf(Error);
      expect((e as Error).name).toBe('EngineBoot');
      expect((e as Error).message).toBe('engine status worker-error');
      expect(w.terminated).toBe(true);
      expect(pools.map((x) => x.terminated)).toEqual([true]);
      expect(w.sent.map((m) => m.t)).not.toContain('atlas');
    },
  );

  it('through the boot chain: the next tier boots', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const render: FakeWorker[] = [];
    const first = held();
    const r = bootChain(attemptsFor({ mode: 'mt', forceT2: false }), (a) =>
      loadBackend({
        forceT2: a.forceT2,
        mode: a.mode,
        markFailed: () => undefined,
        compile: () => Promise.resolve(MODULE),
        text: () => (render.length === 0 ? first.text : Promise.resolve(TEXT)),
        spawnRender: () => {
          const w = new FakeWorker();
          render.push(w);
          if (render.length > 1) {
            queueMicrotask(() => {
              w.status(2);
            });
          }
          return w;
        },
        spawnPool: () => new FakeWorker(),
        timeoutMs: 10_000,
      }),
    );
    await flush();
    render[0]?.status();
    await flush();
    render[0]?.message({ t: 'startup-failed' });
    first.resolve(TEXT);
    const { backend, attempt }: { backend: Backend; attempt: unknown } = await r;
    expect(attempt).toEqual({ mode: 'mt', forceT2: true });
    expect(backend.tier).toBe('t2');
    expect(render[0]?.terminated).toBe(true);
  });
});

describe('a failed status while the text loads (#651 r2)', () => {
  const statusFailures: [string, (w: FakeWorker) => void][] = [
    [
      'the render worker errs before its status',
      (w) => {
        w.trap();
      },
    ],
    [
      'the render worker reports status 4',
      (w) => {
        w.message({ t: 'status', status: 4, adapter: '', cb: 0 });
      },
    ],
  ];

  it.each(statusFailures)(
    '%s, the text held: the boot rejects at once and the next tier starts',
    async (_, fail) => {
      vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const render: FakeWorker[] = [];
      // The first tier's text never settles.
      const never = new Promise<TextResources>(() => undefined);
      const r = bootChain(attemptsFor({ mode: 'mt', forceT2: false }), (a) =>
        loadBackend({
          forceT2: a.forceT2,
          mode: a.mode,
          markFailed: () => undefined,
          compile: () => Promise.resolve(MODULE),
          text: () => (render.length === 0 ? never : Promise.resolve({ atlases: [], faces: [] })),
          spawnRender: () => {
            const w = new FakeWorker();
            render.push(w);
            if (render.length > 1) {
              queueMicrotask(() => {
                w.status(2);
              });
            }
            return w;
          },
          spawnPool: () => new FakeWorker(),
          timeoutMs: 10_000,
        }),
      );
      await flush();
      const w = render[0];
      if (w === undefined) throw new Error('no render worker');
      fail(w);
      await flush();
      expect(w.terminated).toBe(true);
      expect(render).toHaveLength(2);
      const { attempt } = await r;
      expect(attempt).toEqual({ mode: 'mt', forceT2: true });
    },
  );
});

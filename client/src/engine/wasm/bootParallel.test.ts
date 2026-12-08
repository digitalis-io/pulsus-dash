/**
 * #651: the engine's boot does not wait on what it does not need. The text atlases' files are
 * fetched in parallel (the JSONs together, then every page and UI face together), and the render
 * worker starts as soon as the module is compiled, beside the text load; the atlases still reach
 * the worker before any frame's `create`, and a stale or missing atlas still keeps the page on
 * Canvas 2D.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeWorker, flush, MODULE } from '../../test/engineHostKit';
import { AtlasStale, loadText, type TextResources } from './atlas';
import { loadBackend } from './engine';

/** A fetch whose answers wait until the test releases them, by a substring of the URL. */
function heldFetch(manifest: unknown) {
  const requested: string[] = [];
  const waiting = new Map<string, (r: Response) => void>();
  const fn = vi.fn((input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/asset-manifest.json')) {
      return Promise.resolve(
        manifest === null
          ? new Response('{}', { status: 404 })
          : new Response(JSON.stringify(manifest), { status: 200 }),
      );
    }
    requested.push(url);
    return new Promise<Response>((resolve) => waiting.set(url, resolve));
  });
  const release = (part: string, body: string | Uint8Array<ArrayBuffer>): void => {
    for (const [url, resolve] of [...waiting]) {
      if (!url.includes(part)) continue;
      waiting.delete(url);
      resolve(new Response(body, { status: 200 }));
    }
  };
  const has = (part: string): boolean => requested.some((u) => u.includes(part));
  return { fn: fn as unknown as typeof fetch, requested, release, has };
}

const INTER = 'inter-latin-wght-normal.woff2';
const MONO = 'jetbrains-mono-latin-wght-normal.woff2';
const atlasJson = (file: string, page: string): string =>
  JSON.stringify({ source: { file, sha384: 'h' }, pages: [{ file: page }] });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('loadText (#651)', () => {
  it('fetches the atlas JSONs together, then every page and face together, in order', async () => {
    const f = heldFetch(null);
    vi.stubGlobal('fetch', f.fn);
    const p = loadText();
    await flush();
    // Both JSONs before either answers.
    expect(f.has('/inter.json')).toBe(true);
    expect(f.has('/jetbrains-mono.json')).toBe(true);
    // The second answers first: its page and face start without waiting for the first.
    f.release('/jetbrains-mono.json', atlasJson(MONO, 'jetbrains-mono-0.png'));
    await flush();
    expect(f.has('jetbrains-mono-0.png')).toBe(true);
    expect(f.has(MONO.replace('.woff2', ''))).toBe(true);
    f.release('/inter.json', atlasJson(INTER, 'inter-0.png'));
    await flush();
    expect(f.has('inter-0.png')).toBe(true);
    expect(f.has(INTER.replace('.woff2', ''))).toBe(true);
    // Out of order answers; the result keeps the JSON order.
    f.release('jetbrains-mono-latin', new Uint8Array([4]));
    f.release('jetbrains-mono-0.png', new Uint8Array([3]));
    f.release('inter-latin', new Uint8Array([2]));
    f.release('inter-0.png', new Uint8Array([1]));
    const text = await p;
    const dec = (b: Uint8Array): string => new TextDecoder().decode(b);
    expect(
      text.atlases.map(
        (a) => (JSON.parse(dec(a.json)) as { source: { file: string } }).source.file,
      ),
    ).toEqual([INTER, MONO]);
    expect(text.atlases.map((a) => [...a.pages].map((pg) => [...pg]))).toEqual([[[1]], [[3]]]);
    expect(text.faces.map((x) => [x.file, [...x.bytes]])).toEqual([
      [INTER, [2]],
      [MONO, [4]],
    ]);
  });

  it('a stale atlas still rejects AtlasStale', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // With a manifest: every atlas and font file listed by its path, the fonts with other hashes.
    const manifest = { files: [] as { path: string; sha384: string }[] };
    const g = heldFetch(manifest);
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
    for (const u of [...Object.values(ATLAS), ...Object.values(FONTS)]) {
      manifest.files.push({ path: new URL(u, location.href).pathname.slice(1), sha384: 'x' });
    }
    vi.stubGlobal('fetch', g.fn);
    const p = loadText();
    const load = { settled: false };
    const caught = p
      .catch((e: unknown) => e)
      .finally(() => {
        load.settled = true;
      });
    // Answer whatever is asked, in whatever order it is asked, until the load settles.
    for (let i = 0; i < 20 && !load.settled; i++) {
      await flush();
      g.release('/inter.json', atlasJson(INTER, 'inter-0.png'));
      g.release('/jetbrains-mono.json', atlasJson(MONO, 'jetbrains-mono-0.png'));
      g.release('.png', new Uint8Array([1]));
      g.release('.woff2', new Uint8Array([2]));
    }
    expect(await caught).toBeInstanceOf(AtlasStale);
  });
});

describe('the render worker starts beside the text load (#651)', () => {
  const TEXT: TextResources = {
    atlases: [{ json: new Uint8Array([1]), pages: [new Uint8Array([2])] }],
    faces: [{ file: INTER, bytes: new Uint8Array([3]) }],
  };

  function boot(text: Promise<TextResources | null>) {
    const render: FakeWorker[] = [];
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
      spawnPool: () => new FakeWorker(),
      timeoutMs: 10_000,
    });
    return { p, render };
  }

  it('boots the worker before the text resolves; the atlases go before any create', async () => {
    let resolveText: (t: TextResources) => void = () => undefined;
    const text = new Promise<TextResources>((r) => {
      resolveText = r;
    });
    const { p, render } = boot(text);
    await flush();
    const w = render[0];
    expect(w?.sent[0]).toMatchObject({ t: 'boot', module: MODULE });
    w?.status();
    await flush();
    let done = false;
    void p.then(() => {
      done = true;
    });
    await flush();
    // Booted, but the backend waits for the text: no frame can be created before the atlases.
    expect(done).toBe(false);
    resolveText(TEXT);
    const b = await p;
    b.createFrame({} as OffscreenCanvas, { timeZone: 'UTC', keyTarget: null }, () => undefined);
    const kinds = (w?.sent ?? []).map((m) => m.t);
    expect(kinds.slice(0, 3)).toEqual(['boot', 'atlas', 'face']);
    expect(kinds).toContain('create');
  });

  it('a stale atlas during the boot rejects with it and ends the worker', async () => {
    let rejectText: (e: unknown) => void = () => undefined;
    const text = new Promise<TextResources>((_, r) => {
      rejectText = r;
    });
    const { p, render } = boot(text);
    const caught = p.catch((e: unknown) => e);
    await flush();
    expect(render).toHaveLength(1);
    rejectText(new AtlasStale('atlas-stale'));
    expect(await caught).toBeInstanceOf(AtlasStale);
    expect(render[0]?.terminated).toBe(true);
  });

  it('a stale atlas after the status rejects with it and ends the worker', async () => {
    let rejectText: (e: unknown) => void = () => undefined;
    const text = new Promise<TextResources>((_, r) => {
      rejectText = r;
    });
    const { p, render } = boot(text);
    const caught = p.catch((e: unknown) => e);
    await flush();
    render[0]?.status();
    await flush();
    rejectText(new AtlasStale('atlas-stale'));
    expect(await caught).toBeInstanceOf(AtlasStale);
    expect(render[0]?.terminated).toBe(true);
  });
});

/**
 * The engine's text atlases (#69 Part 1, plan §4.1; ADR-0016, T03 §7.3): the latin MSDF atlas of
 * each UI face is made from the very font the DOM uses. Each atlas JSON records its font's file
 * and SHA-384; boot compares it with the BFF-verified manifest's hash of that font, and a mismatch
 * keeps the page on Canvas 2D.
 */
import { manifestFiles, pathOf } from './integrity';

/** An atlas's record of its font (`source` in the atlas JSON). */
export interface AtlasSource {
  /** The font's file name in `client/src/assets/fonts/`. */
  readonly file: string;
  /** Base64 SHA-384, as the manifest has it. */
  readonly sha384: string;
}

export interface ManifestFile {
  readonly path: string;
  readonly sha384: string;
}

export type AtlasCheck = { readonly ok: true } | { readonly ok: false; readonly file: string };

/** The fonts already warned about (once per page). */
const warned = new Set<string>();

/** `assets/inter-latin-wght-normal-AbC12.woff2` (or unhashed) is the font `inter-latin-wght-normal.woff2`. */
function isFont(path: string, file: string): boolean {
  const stem = file.replace(/\.woff2$/, '');
  const name = path.replace(/^.*\//, '');
  return (
    name === file ||
    new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[A-Za-z0-9_-]+\\.woff2$`).test(name)
  );
}

/**
 * Each source's font in the manifest (by its stem, hashed or not) has the source's hash; else the
 * first stale font, warned once (`pulsus engine: atlas-stale`; #611: the category only, never the
 * file's name). Without a manifest (a dev
 * server) there is nothing to compare.
 */
export function verifyAtlas(
  manifest: readonly ManifestFile[] | null,
  sources: readonly AtlasSource[],
  warn: (msg: string) => void,
): AtlasCheck {
  if (manifest === null) return { ok: true };
  for (const src of sources) {
    const entry = manifest.find((f) => isFont(f.path, src.file));
    if (entry === undefined || entry.sha384 !== src.sha384) {
      if (!warned.has(src.file)) {
        warned.add(src.file);
        warn('pulsus engine: atlas-stale');
      }
      return { ok: false, file: src.file };
    }
  }
  return { ok: true };
}

/** What the worker's text needs at boot: the atlases (JSON and pages) and the two UI faces. */
export interface TextResources {
  readonly atlases: readonly { readonly json: Uint8Array; readonly pages: readonly Uint8Array[] }[];
  readonly faces: readonly { readonly file: string; readonly bytes: Uint8Array }[];
}

/** The atlas files and fonts as Vite emits them (hashed URLs, verified by the asset manifest). */
const ATLAS_URLS = import.meta.glob<string>('../../assets/msdf/latin/*', {
  query: '?url',
  import: 'default',
  eager: true,
});
const UI_FONT_URLS = import.meta.glob<string>('../../assets/fonts/*.woff2', {
  query: '?url',
  import: 'default',
  eager: true,
});
const FALLBACK_URLS = import.meta.glob<string>('../../assets/fonts/fallback/*.woff2', {
  query: '?url',
  import: 'default',
  eager: true,
});

const byName = (m: Record<string, string>, name: string): string | undefined =>
  Object.entries(m).find(([k]) => k.endsWith(`/${name}`))?.[1];

/** An atlas or font file's bytes: with the manifest's SHA-384 when there is one (ADR-0016). */
async function fetchVerified(
  url: string,
  manifest: readonly ManifestFile[] | null,
): Promise<Uint8Array> {
  const f = globalThis.fetch.bind(globalThis);
  let init: RequestInit = {};
  if (manifest !== null) {
    const entry = manifest.find((m) => m.path === pathOf(url));
    if (entry === undefined) throw new Error(`not in the manifest: ${url}`);
    init = { integrity: `sha384-${entry.sha384}` };
  }
  const r = await f(url, init);
  if (!r.ok) throw new Error(`${String(r.status)}: ${url}`);
  return new Uint8Array(await r.arrayBuffer());
}

/** The atlas's stale font (`AtlasStale`): the engine stays off, the session is not marked. */
export class AtlasStale extends Error {
  override readonly name = 'AtlasStale';
}

/** One atlas: its JSON's bytes and font, its pages' bytes and its font's bytes. */
interface LoadedAtlas {
  readonly json: Uint8Array;
  readonly source: AtlasSource;
  readonly pages: Uint8Array[];
  readonly face: Uint8Array;
}

/**
 * An atlas JSON, then its pages and its UI face together (#651). Its font is checked first: one
 * the manifest does not list, lists with another hash, or the build does not hold is
 * `AtlasStale`, and its face is never fetched (`warn` once per load).
 */
async function loadAtlas(
  jsonUrl: string,
  manifest: readonly ManifestFile[] | null,
  warn: (msg: string) => void,
): Promise<LoadedAtlas> {
  const json = await fetchVerified(jsonUrl, manifest);
  const parsed = JSON.parse(new TextDecoder().decode(json)) as {
    source: AtlasSource;
    pages: { file: string }[];
  };
  if (!verifyAtlas(manifest, [parsed.source], warn).ok) throw new AtlasStale('atlas-stale');
  const faceUrl = byName(UI_FONT_URLS, parsed.source.file);
  if (faceUrl === undefined) throw new AtlasStale('atlas-stale');
  const pageUrls = parsed.pages.map((p) => {
    const url = byName(ATLAS_URLS, p.file);
    if (url === undefined) throw new Error(`no atlas page ${p.file}`);
    return url;
  });
  const [face, ...pages] = await Promise.all(
    [faceUrl, ...pageUrls].map((u) => fetchVerified(u, manifest)),
  );
  if (face === undefined) throw new Error(`no font ${parsed.source.file}`);
  return { json, source: parsed.source, pages, face };
}

/**
 * Loads and verifies the text resources (plan §4.1): the manifest, then every atlas at once (#651):
 * its JSON, its font checked against the manifest's hash, then its pages and its UI face together,
 * each fetched with its manifest SHA-384. Rejects with `AtlasStale` on a stale atlas (a font the
 * manifest does not list or lists with another hash, or that the build does not hold), with
 * another error when a file does not load (both keep the page on Canvas 2D). The result keeps the
 * files' order.
 */
export async function loadText(): Promise<TextResources> {
  const manifest = await manifestFiles(globalThis.fetch.bind(globalThis));
  const jsonUrls = Object.entries(ATLAS_URLS).filter(([k]) => k.endsWith('.json'));
  let warned = false;
  const warn = (m: string): void => {
    if (warned) return;
    warned = true;
    console.warn(m);
  };
  const loaded = await Promise.all(jsonUrls.map(([, url]) => loadAtlas(url, manifest, warn)));
  return {
    atlases: loaded.map((a) => ({ json: a.json, pages: a.pages })),
    faces: loaded.map((a) => ({ file: a.source.file, bytes: a.face })),
  };
}

/** A lazy fallback face (plan §4.1, T03 §7.3): its bytes, verified like every asset. */
export async function loadFallbackFace(file: string): Promise<Uint8Array> {
  const url = byName(FALLBACK_URLS, file);
  if (url === undefined) throw new Error(`no fallback face ${file}`);
  const manifest = await manifestFiles(globalThis.fetch.bind(globalThis));
  return fetchVerified(url, manifest);
}

/**
 * `ci:bundle-size` (PRF-033, ADR-0014 §8): brotli (quality 11) sizes of `dist/` per chunk class
 * against `bundle-budgets.json` (1 KB = 1 000 bytes), after checking that every required M-UI1
 * artefact exists, so a build that drops a route, the CSS or a font cannot pass by being smaller.
 * The engine (PRF-009, plan #68 C1, C2d2 §3.4) is one row per mode: `engine-mt`
 * (`assets/dash-engine-mt-*`: its wasm, glue, render and pool workers) and `engine-st`
 * (`assets/dash-engine-st-*`: wasm, glue, ST render worker), each with every shared
 * `assets/dash-engine-*` chunk (adapter, frames, ring). Each mode's wasm and glue are required;
 * every engine file is lazy (never in the initial JS) and outside `totalExceptEngine`; PRF-009's
 * core total (initial JS + initial CSS + that mode's row) is checked per mode (`core mt`, `core st`).
 * With `required.geoAssets` (plan #231 §3.3) the geo basemap and gazetteer are each exactly one
 * `assets/{basemap,gazetteer}-<hash>.json` and one row (`geo-basemap`, `geo-gazetteer`) inside the
 * total; the `geo-assets` entry chunk that names them is a lazy chunk.
 *
 * The engine's text (#69 Part 1, T03 §7.3) is the engine's, read only by its render worker and
 * outside `fonts` and `totalExceptEngine`: the Latin MSDF atlases (`assets/{inter,jetbrains-mono}-
 * <hash>.json` and `-<page>-<hash>.png`) are one row, `engine-atlases` (≤ 250 KB), and each lazy
 * fallback face (`assets/noto-sans*-<hash>.woff2`) its own row, `fallback-face`.
 *
 * The total of a production build (no `src/dev/` module in its manifest: the `http` build) is
 * `totalExceptEngine` (row `total`). A build that carries the dev-only galleries and harnesses
 * (the stub build) is `totalExceptEngineStub` (row `total (stub)`), a looser cap that still catches
 * runaway growth: the owner decided on 2026-12-13 that the total budget (2 MB since 2026-12-26) applies to
 * the production artefact (ADR-0014 §8).
 *
 * The sign-in page (#60) is a build of its own, listed in `.vite/signin.json`: rows `signinJs` and
 * `signinCss`, inside the total.
 *
 * Build-output boundaries (plan #263): no `required.lazyModules` entry is in the initial JS
 * (`lazy-in-initial`), and the `geo-assets` entry stays its own lazy entry (`geo-entry-merged`).
 * Initial JS less than `NEAR_BUDGET_BYTES` below its budget is a `near-budget:initialJs` warning.
 *
 * Usage: node scripts/bundle-size.ts [dist] [budgets]
 * Exit: 0 no findings or only warnings, 1 errors, 2 `dist/` or its manifest unreadable.
 */
import { brotliCompressSync, constants } from 'node:zlib';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SIGNIN_MANIFEST } from '../config/signinPage.ts';
import { isError, readJson, record, report, type Finding } from './lib/report.ts';

const CLIENT_ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * Plan #263: initial JS within this many bytes below its budget is a report-only
 * `near-budget:initialJs` warning (exit code unchanged), so a chunking or budget decision is made
 * before the budget is crossed.
 */
export const NEAR_BUDGET_BYTES = 3000;

export interface Budgets {
  initialRouteModules: string[];
  required: {
    files: string[];
    lazyModules: string[];
    fonts: string[];
    initialCss: boolean;
    geoAssets: boolean;
  };
  budgets: Record<BudgetClass, number>;
  editorModules: string[];
}

export type BudgetClass =
  | 'initialJs'
  | 'initialCss'
  | 'lazyChunk'
  | 'editorChunk'
  | 'fonts'
  | 'totalExceptEngine'
  | 'totalExceptEngineStub'
  | 'engineMt'
  | 'engineSt'
  | 'core'
  | 'geoBasemap'
  | 'geoGazetteer'
  | 'signinJs'
  | 'signinCss'
  | 'engineAtlases'
  | 'fallbackFace';

interface ManifestChunk {
  file: string;
  isEntry?: boolean;
  isDynamicEntry?: boolean;
  imports?: string[];
  css?: string[];
  assets?: string[];
}

export interface SizeRow {
  cls: BudgetClass;
  file: string;
  bytes: number;
  budget: number;
}

export function brotliSize(buf: Buffer): number {
  return brotliCompressSync(buf, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: 11,
      [constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
    },
  }).length;
}

function listFiles(dir: string, root = dir, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) listFiles(p, root, out);
    else out.push(relative(root, p).split(sep).join('/'));
  }
  return out;
}

function parseManifest(v: unknown): Map<string, ManifestChunk> {
  const m = new Map<string, ManifestChunk>();
  for (const [key, value] of Object.entries(record(v, 'manifest'))) {
    const c = record(value, `manifest["${key}"]`);
    if (typeof c['file'] !== 'string') continue;
    const list = (x: unknown): string[] =>
      Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : [];
    m.set(key, {
      file: c['file'],
      isEntry: c['isEntry'] === true,
      isDynamicEntry: c['isDynamicEntry'] === true,
      imports: list(c['imports']),
      css: list(c['css']),
      assets: list(c['assets']),
    });
  }
  return m;
}

export function parseBudgets(v: unknown): Budgets {
  const b = record(v, 'bundle-budgets.json');
  const req = record(b['required'], 'required');
  const strs = (x: unknown): string[] =>
    Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : [];
  const budgets = record(b['budgets'], 'budgets');
  const num = (k: BudgetClass): number => (typeof budgets[k] === 'number' ? budgets[k] : 0);
  return {
    initialRouteModules: strs(b['initialRouteModules']),
    required: {
      files: strs(req['files']),
      lazyModules: strs(req['lazyModules']),
      fonts: strs(req['fonts']),
      initialCss: req['initialCss'] === true,
      geoAssets: req['geoAssets'] === true,
    },
    budgets: {
      initialJs: num('initialJs'),
      initialCss: num('initialCss'),
      lazyChunk: num('lazyChunk'),
      editorChunk: num('editorChunk'),
      fonts: num('fonts'),
      totalExceptEngine: num('totalExceptEngine'),
      totalExceptEngineStub: num('totalExceptEngineStub'),
      engineMt: num('engineMt'),
      engineSt: num('engineSt'),
      core: num('core'),
      geoBasemap: num('geoBasemap'),
      geoGazetteer: num('geoGazetteer'),
      signinJs: num('signinJs'),
      signinCss: num('signinCss'),
      engineAtlases: num('engineAtlases'),
      fallbackFace: num('fallbackFace'),
    },
    editorModules: strs(b['editorModules']),
  };
}

function missing(what: string, message: string): Finding {
  return { rule: `missing-artefact:${what}`, file: 'dist', subject: what, message };
}

/** The file name of every chunk holding an editor module (`vite.config.ts` `chunkFileNames`). */
const EDITOR_FILE = /^assets\/editor-[^/]+\.js$/;

/** Every engine file (`vite.config.ts`: chunks, workers and the wasm are `dash-engine-*`). */
const ENGINE_FILE = /^assets\/dash-engine-[^/]+\.(js|wasm)$/;
/**
 * The engine modes (`vite.config.ts` `enginePrefix`), their budget classes and the manifest key of
 * their glue chunk (plan #68 C2d2).
 */
const ENGINE_MODES = [
  ['mt', 'engineMt', 'virtual:dash-engine'],
  ['st', 'engineSt', 'virtual:dash-engine-st'],
] as const;
const modeOf = (f: string): 'mt' | 'st' | null =>
  f.startsWith('assets/dash-engine-mt-')
    ? 'mt'
    : f.startsWith('assets/dash-engine-st-')
      ? 'st'
      : null;

/** The `geo-assets` entry (`vite.config.ts` `input`) and its file (plan #231 §3.2, plan #263). */
const GEO_ENTRY_KEY = 'src/vis/geo/urls.ts';
const GEO_ENTRY_FILE = /^assets\/geo-assets-[^/]+\.js$/;

/** The geo assets (`src/vis/geo/urls.ts`, plan #231 §3.3): class, file pattern, row and name. */
/** The engine's Latin MSDF atlases (#69 Part 1): each face's JSON and its pages. */
const ENGINE_ATLAS = /^assets\/(?:inter|jetbrains-mono)(?:-\d+)?-[A-Za-z0-9_-]+\.(?:json|png)$/;
/** The engine's lazy fallback faces (#69 Part 1). */
const FALLBACK_FACE = /^assets\/noto-sans[a-z0-9-]*-[A-Za-z0-9_-]+\.woff2$/;

const GEO_ASSETS = [
  ['geoBasemap', /^assets\/basemap-[A-Za-z0-9_-]+\.json$/, 'geo-basemap', 'geo basemap'],
  ['geoGazetteer', /^assets\/gazetteer-[A-Za-z0-9_-]+\.json$/, 'geo-gazetteer', 'geo gazetteer'],
] as const;

/**
 * The editor closure (plan #63 Part C §3.6): the files of the `editorModules` entries and every
 * `assets/editor-*.js` file reachable from them through static manifest `imports`. The walk goes
 * only through `editor-*` files: any other import (the entry, a shared chunk, the route chunk) is
 * neither counted nor walked through, and keeps its own initial or lazy row.
 */
export function editorClosure(
  manifest: ReadonlyMap<string, ManifestChunk>,
  entries: readonly string[],
): Set<string> {
  const files = new Set<string>();
  const keys = new Set<string>();
  const walk = (key: string, entry: boolean): void => {
    if (keys.has(key)) return;
    const c = manifest.get(key);
    if (c === undefined || (!entry && !EDITOR_FILE.test(c.file))) return;
    keys.add(key);
    files.add(c.file);
    for (const i of c.imports ?? []) walk(i, false);
  };
  for (const e of entries) walk(e, true);
  return files;
}

export interface BundleResult {
  findings: Finding[];
  rows: SizeRow[];
  /** 2 when dist/ or the manifest is unreadable. */
  exitCode: 0 | 1 | 2;
}

export function checkBundle(dist: string, budgetsJson: unknown): BundleResult {
  const budgets = parseBudgets(budgetsJson);
  const findings: Finding[] = [];
  const rows: SizeRow[] = [];

  const manifestPath = join(dist, '.vite', 'manifest.json');
  if (!existsSync(dist) || !statSync(dist).isDirectory()) {
    return {
      findings: [missing('dist', 'dist/ does not exist: run npm run build')],
      rows,
      exitCode: 2,
    };
  }
  if (!existsSync(manifestPath)) {
    return {
      findings: [missing('.vite/manifest.json', 'the Vite manifest is missing (build.manifest)')],
      rows,
      exitCode: 2,
    };
  }
  let manifest: Map<string, ManifestChunk>;
  try {
    manifest = parseManifest(readJson(manifestPath));
  } catch {
    return {
      findings: [missing('.vite/manifest.json', 'the Vite manifest does not parse')],
      rows,
      exitCode: 2,
    };
  }

  // Required artefacts.
  for (const f of budgets.required.files) {
    if (!existsSync(join(dist, f))) findings.push(missing(f, `${f} is missing from dist/`));
  }
  const entry = manifest.get('index.html');
  if (entry?.isEntry !== true)
    findings.push(missing('index.html', 'no manifest entry index.html with isEntry'));
  for (const m of budgets.initialRouteModules) {
    if (!manifest.has(m)) findings.push(missing(m, `no manifest entry for ${m}`));
  }
  for (const m of budgets.required.lazyModules) {
    if (manifest.get(m)?.isDynamicEntry !== true) {
      findings.push(missing(m, `no dynamic-entry manifest entry for ${m}`));
    }
  }

  // Initial set: entry + its static imports + each initial route module and its static imports.
  const initial = new Set<string>();
  const visit = (key: string): void => {
    if (initial.has(key)) return;
    const c = manifest.get(key);
    if (c === undefined) return;
    initial.add(key);
    for (const i of c.imports ?? []) visit(i);
  };
  if (entry !== undefined) visit('index.html');
  for (const m of budgets.initialRouteModules) visit(m);
  const initialCss = new Set<string>();
  for (const k of initial) for (const css of manifest.get(k)?.css ?? []) initialCss.add(css);
  if (budgets.required.initialCss && initialCss.size === 0) {
    findings.push(missing('initial-css', 'the initial chunks reference no CSS file'));
  }

  const allFiles = listFiles(dist).filter((f) => !f.startsWith('.vite/'));
  const fileSet = new Set(allFiles);
  for (const stem of budgets.required.fonts) {
    const re = new RegExp(
      `^assets/${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[A-Za-z0-9_-]+\\.woff2$`,
    );
    const n = allFiles.filter((f) => re.test(f)).length;
    if (n !== 1)
      findings.push(
        missing(`font ${stem}`, `expected exactly one ${stem} font, found ${String(n)}`),
      );
  }

  const named = new Set<string>();
  for (const c of manifest.values()) {
    named.add(c.file);
    for (const x of c.css ?? []) named.add(x);
    for (const x of c.assets ?? []) named.add(x);
  }
  for (const f of [...named].sort()) {
    if (!fileSet.has(f))
      findings.push(missing(f, `${f} is named in the manifest but missing on disk`));
  }

  // Budgets.
  const sizes = new Map<string, number>();
  const size = (f: string): number => {
    let s = sizes.get(f);
    if (s === undefined) {
      s = fileSet.has(f) ? brotliSize(readFileSync(join(dist, f))) : 0;
      sizes.set(f, s);
    }
    return s;
  };
  const over = (cls: BudgetClass, file: string, bytes: number): void => {
    const budget = budgets.budgets[cls];
    rows.push({ cls, file, bytes, budget });
    if (bytes > budget) {
      findings.push({
        rule: `over-budget:${cls}`,
        file,
        subject: cls,
        message: `${String(bytes)} bytes brotli, budget ${String(budget)}`,
      });
    }
  };

  const initialJsFiles = [...initial]
    .map((k) => manifest.get(k)?.file ?? '')
    .filter((f) => f !== '');
  const initialJs = [...new Set(initialJsFiles)].reduce((a, f) => a + size(f), 0);
  over('initialJs', 'initial JS', initialJs);
  const headroom = budgets.budgets.initialJs - initialJs;
  if (headroom >= 0 && headroom < NEAR_BUDGET_BYTES) {
    findings.push({
      rule: 'near-budget:initialJs',
      file: 'initial JS',
      subject: 'initialJs',
      severity: 'warning',
      message: `${String(initialJs)} bytes brotli, ${String(headroom)} below the budget ${String(budgets.budgets.initialJs)}: a chunking or budget decision is due (#253)`,
    });
  }
  const initialCssBytes = [...initialCss].reduce((a, f) => a + size(f), 0);
  over('initialCss', 'initial CSS', initialCssBytes);
  const initialFileSet = new Set(initialJsFiles);
  for (const m of budgets.required.lazyModules) {
    const f = manifest.get(m)?.file;
    if (f !== undefined && initialFileSet.has(f)) {
      findings.push({
        rule: 'lazy-in-initial',
        file: f,
        subject: m,
        message: `${m} (${f}) is in the initial JS; it must load lazily`,
      });
    }
  }
  if (budgets.required.geoAssets) {
    const geo = manifest.get(GEO_ENTRY_KEY);
    const why =
      geo === undefined
        ? 'has no manifest entry'
        : geo.isEntry !== true
          ? 'is not an entry'
          : !GEO_ENTRY_FILE.test(geo.file)
            ? `is ${geo.file}, not assets/geo-assets-*.js`
            : (geo.imports ?? []).length > 0
              ? `has static imports (${(geo.imports ?? []).join(', ')})`
              : initialFileSet.has(geo.file)
                ? `is in the initial JS (${geo.file})`
                : undefined;
    if (why !== undefined) {
      findings.push({
        rule: 'geo-entry-merged',
        file: geo?.file ?? 'dist',
        subject: GEO_ENTRY_KEY,
        message: `the geo-assets entry ${GEO_ENTRY_KEY} ${why}; it must stay its own lazy entry`,
      });
    }
  }
  const editor = editorClosure(manifest, budgets.editorModules);
  for (const f of [...editor].sort()) {
    if (initialFileSet.has(f)) {
      findings.push({
        rule: 'editor-in-initial',
        file: f,
        subject: 'editorChunk',
        message: `${f} is in the initial JS`,
      });
    }
  }
  if (editor.size > 0) {
    over(
      'editorChunk',
      `editor closure (${String(editor.size)} files)`,
      [...editor].reduce((a, f) => a + size(f), 0),
    );
  }
  for (const f of allFiles.filter((x) => EDITOR_FILE.test(x) && !editor.has(x)).sort()) {
    findings.push({
      rule: 'editor-orphan',
      file: f,
      subject: 'editorChunk',
      message: `${f} is named as editor code but no editor entry reaches it`,
    });
  }
  const engine = allFiles.filter((f) => ENGINE_FILE.test(f)).sort();
  for (const f of engine.filter((x) => initialFileSet.has(x))) {
    findings.push({
      rule: 'engine-in-initial',
      file: f,
      subject: 'engine',
      message: `${f} is in the initial JS; the engine loads on the first chart frame`,
    });
  }
  const engineSet = new Set(engine);
  const shared = engine.filter((f) => modeOf(f) === null);
  for (const [mode, cls, glueKey] of ENGINE_MODES) {
    const own = engine.filter((f) => modeOf(f) === mode);
    if (!own.some((f) => f.endsWith('.wasm'))) {
      findings.push(
        missing(
          `engine-${mode}-wasm`,
          `no assets/dash-engine-${mode}-*.wasm: build the engine (make engine-wasm)`,
        ),
      );
    }
    // The mode's glue: the chunk the manifest names for its virtual module, a file of that mode.
    const glue = manifest.get(glueKey)?.file;
    if (glue === undefined || !own.includes(glue)) {
      findings.push(
        missing(
          `engine-${mode}-js`,
          `no glue chunk of ${glueKey} (assets/dash-engine-${mode}-*.js): build the engine (make engine-wasm)`,
        ),
      );
    }
    if (own.length === 0) continue;
    const files = [...own, ...shared];
    const bytes = files.reduce((a, f) => a + size(f), 0);
    over(cls, `engine-${mode} (${String(files.length)} files)`, bytes);
    over('core', `core ${mode}`, initialJs + initialCssBytes + bytes);
  }
  // The sign-in page (#60): its own build in the same directory (`config/signinPage.ts`).
  if (budgets.required.files.includes(SIGNIN_MANIFEST) && fileSet.has('signin.html')) {
    const files = new Set<string>();
    for (const c of parseManifest(readJson(join(dist, SIGNIN_MANIFEST))).values()) {
      files.add(c.file);
      for (const x of c.css ?? []) files.add(x);
    }
    for (const [cls, ext] of [
      ['signinJs', '.js'],
      ['signinCss', '.css'],
    ] as const) {
      const own = [...files].filter((f) => f.endsWith(ext));
      if (own.length === 0) findings.push(missing(cls, `the sign-in page has no ${ext} file`));
      over(
        cls,
        `sign-in page ${ext}`,
        own.reduce((a, f) => a + size(f), 0),
      );
    }
  }
  if (budgets.required.geoAssets) {
    for (const [cls, re, row, what] of GEO_ASSETS) {
      const files = allFiles.filter((f) => re.test(f));
      const [file] = files;
      if (files.length !== 1 || file === undefined) {
        findings.push(
          missing(what, `expected exactly one ${what} asset, found ${String(files.length)}`),
        );
      } else {
        over(cls, row, size(file));
      }
    }
  }
  const seen = new Set<string>();
  for (const c of manifest.values()) {
    const f = c.file;
    if (
      !f.endsWith('.js') ||
      initialFileSet.has(f) ||
      editor.has(f) ||
      engineSet.has(f) ||
      seen.has(f)
    )
      continue;
    seen.add(f);
    over('lazyChunk', f, size(f));
  }
  const atlases = allFiles.filter((f) => ENGINE_ATLAS.test(f));
  const faces = allFiles.filter((f) => FALLBACK_FACE.test(f));
  const engineText = new Set([...atlases, ...faces]);
  over(
    'engineAtlases',
    'engine-atlases',
    atlases.reduce((a, f) => a + size(f), 0),
  );
  for (const f of faces) over('fallbackFace', f, size(f));
  const fonts = allFiles.filter(
    (f) => f.startsWith('assets/') && f.endsWith('.woff2') && !engineText.has(f),
  );
  over(
    'fonts',
    'fonts',
    fonts.reduce((a, f) => a + size(f), 0),
  );
  // A build with dev-only modules (the stub build) has its own, looser total (2026-12-13).
  const devBuild = [...manifest.keys()].some((k) => k.startsWith('src/dev/'));
  over(
    devBuild ? 'totalExceptEngineStub' : 'totalExceptEngine',
    devBuild ? 'total (stub)' : 'total',
    allFiles
      .filter((f) => !engineSet.has(f) && !engineText.has(f))
      .reduce((a, f) => a + size(f), 0),
  );

  return { findings, rows, exitCode: findings.some(isError) ? 1 : 0 };
}

export function main(argv: readonly string[]): number {
  const dist = argv[0] ?? join(CLIENT_ROOT, 'dist');
  let budgets: unknown;
  try {
    budgets = readJson(argv[1] ?? join(CLIENT_ROOT, 'bundle-budgets.json'));
  } catch (e) {
    console.error(`error[input] ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  const r = checkBundle(dist, budgets);
  for (const row of r.rows) {
    console.log(`${row.cls}, ${row.file}, ${String(row.bytes)}, ${String(row.budget)}`);
  }
  const code = report(r.findings);
  return r.exitCode === 2 ? 2 : code;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));

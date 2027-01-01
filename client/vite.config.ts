import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import optimizeLocales from '@react-aria/optimize-locales-plugin';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin, type UserConfig } from 'vite';
import {
  CONTACTS_GROUP,
  INITIAL_GROUP,
  LEAVE_GROUP,
  SILENCE_API_GROUP,
  VIRTUAL_GROUP,
} from './config/chunks.ts';
import { chunkPreload } from './config/chunkPreload.ts';
import { dashEngine } from './config/dashEngine.ts';
import { devHeaders, productionHeaders } from './config/headers.ts';
import { shortClassNames } from './config/classNames.ts';
import { moduleGraphPlugins } from './config/moduleGraph.ts';
import { previewManifest } from './config/previewManifest.ts';
import { signinPage } from './config/signinPage.ts';
import { slimPackages } from './config/slimPackages.ts';

/**
 * Modules of the editor chunk (plan #63 Part C §3.6): `src/editor/` except `lang/index.ts` and
 * `lang/types.ts` (the route imports them) and the readers for log queries and PromQL with what both
 * share (the pages' own, without the editor), and the 17 packages of `dependency-policy.json`
 * `runtimeClosure.query-editor`. Every chunk holding one is named `editor-*`, so `ci:bundle-size`
 * measures the editor as one closure and `e2e:lazy-load` can name its files.
 */
const EDITOR_MODULE =
  /\/src\/editor\/(?!lang\/(?:change|index|strings|types)\.ts$|lang\/logql\/(?:box|chips|count|countEdit|countWords|counting|edit|everything|faults|lineTexts|literals|read)\.ts$|lang\/promql\/(?:args|arrange|edit|facts|functions|group|labels|meet|metric|read|rewrite|sense|steps|unit|values|work)\.ts$)|\/node_modules\/(?:@codemirror|@lezer|@marijn|@prometheus-io|crelt|lru-cache|style-mod|w3c-keyname)\//;

/**
 * #752 review r1: the query editor's UI entries (`editor.ts`, `logqlEditor.ts`) are `editor-ui-*`,
 * still `editor-*` for the editor closure, so `e2e:lazy-load text board` can tell them from the
 * PromQL language chunks a board never seen starts at route start (#649).
 */
const EDITOR_UI_ENTRY = /\/src\/editor\/(?:editor|logqlEditor)\.ts$/;

const root = fileURLToPath(new URL('.', import.meta.url));

// `dash-module-ids` (plan #198 Part 2a §3.6): each build's module graph, workers included.
const moduleIds = moduleGraphPlugins(`${root}node_modules/.cache/dash-build`);

/** Engine modules: their chunks are `dash-engine-*` (`ci:bundle-size` engine rows). */
const ENGINE_MODULE = /\/src\/engine\/wasm\/|dash-engine/;
/**
 * Plan #68 C2d2 §3.4: modules of one engine mode only. A chunk with an MT-only module is
 * `dash-engine-mt-*`, with an ST-only one `dash-engine-st-*`, any other engine chunk (the adapter,
 * frames, ring) `dash-engine-*`, counted in both modes' rows.
 */
const MT_MODULE =
  /\/src\/engine\/wasm\/gen(?:-probe)?\/|\0virtual:dash-engine$|\/(?:render|pool)\.worker\.ts$/;
const ST_MODULE =
  /\/src\/engine\/wasm\/gen-st(?:-probe)?\/|\0virtual:dash-engine-st$|\/render-st\.worker\.ts$/;

/** A chunk with an engine module is an engine chunk (`dash-engine-*`, the engine rows). */
const isEngineChunk = (ids: readonly string[]): boolean => ids.some((id) => ENGINE_MODULE.test(id));

/** `dash-engine-mt-`, `dash-engine-st-` or `dash-engine-` for an engine chunk's modules. */
function enginePrefix(ids: readonly string[]): string {
  if (ids.some((id) => MT_MODULE.test(id))) return 'dash-engine-mt-';
  if (ids.some((id) => ST_MODULE.test(id))) return 'dash-engine-st-';
  return 'dash-engine-';
}

/** The engine wasm per mode: `dash_core_st_bg.wasm` is ST's, any other MT's. */
const wasmName = (names: readonly string[]): string =>
  names.some((n) => n.includes('dash_core_st'))
    ? 'assets/dash-engine-st-[hash][extname]'
    : 'assets/dash-engine-mt-[hash][extname]';
const pkg = JSON.parse(readFileSync(`${root}package.json`, 'utf8')) as { version: string };

// The BFF the dev server proxies to (ADR-0014 §6). Never logged.
const bff = process.env['PULSUS_DASH_DEV_BFF'] ?? 'http://localhost:8080';

/**
 * The client's Vite configuration with `engine` as the `virtual:dash-engine` plugin. `vite build`,
 * the dev server and `vite preview` use `dashEngine` (this file's default export): without the
 * engine they refuse to run, whatever the environment (plan #256 §3.3, ADR-0031). Only
 * `vitest.config.ts` passes `absentEngine`, so the unit tests, which never load the engine, run
 * without it.
 */
export function clientConfig(engine: (root: string) => Plugin): UserConfig {
  return {
    plugins: [
      react(),
      optimizeLocales.vite({ locales: ['en-US'] }),
      // `virtual:dash-engine`: the engine's glue; without it `vite build` and the dev server refuse
      // to run (plan #256 §3.3, ADR-0031).
      engine(root),
      moduleIds.main,
      // Builds only (#769): an import requests its failed stylesheets again.
      chunkPreload(root),
      // Builds only (#777): short CSS module class names, and no package code the app cannot reach.
      shortClassNames(root),
      slimPackages(root),
      // Builds only (#60): the sign-in page, in a build of its own.
      signinPage(root),
      // `vite preview` only: the computed `/asset-manifest.json`, loopback only (plan #256 §3.5).
      previewManifest(),
    ],
    resolve: {
      // `findIframes` (plan #198 Part 2a §3.3): `parse5-sax-parser`'s tokenizer driver without its
      // `SAXParser` entry, which extends `node:stream` (pinned at 8.0.1; applies to vitest too).
      alias: [
        {
          find: /^parse5-sax-parser\/feedback$/,
          replacement: `${root}node_modules/parse5-sax-parser/dist/parser-feedback-simulator.js`,
        },
      ],
    },
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
    },
    build: {
      assetsInlineLimit: 0,
      manifest: true,
      modulePreload: { polyfill: false },
      rolldownOptions: {
        // `geo-assets` (plan #231 §3.2): `src/vis/geo/urls.ts` imports the geo assets with `?url`, so
        // the build content-hashes and emits them, and the signed manifest lists them, before any
        // route imports the geo modules (T24-087).
        input: { index: `${root}index.html`, 'geo-assets': `${root}src/vis/geo/urls.ts` },
        output: {
          // Plan #263: the static closure of `index.html` is one chunk, the entry (PRF-033); #590:
          // the list virtualiser is its own lazy chunk.
          codeSplitting: {
            groups: [INITIAL_GROUP, VIRTUAL_GROUP, LEAVE_GROUP, CONTACTS_GROUP, SILENCE_API_GROUP],
          },
          chunkFileNames: (c) =>
            c.facadeModuleId !== null && EDITOR_UI_ENTRY.test(c.facadeModuleId)
              ? 'assets/editor-ui-[hash].js'
              : c.moduleIds.some((id) => EDITOR_MODULE.test(id))
                ? 'assets/editor-[hash].js'
                : isEngineChunk(c.moduleIds)
                  ? `assets/${enginePrefix(c.moduleIds)}[hash].js`
                  : 'assets/[name]-[hash].js',
          assetFileNames: (a) =>
            a.names.some((n) => n.endsWith('.wasm'))
              ? wasmName(a.names)
              : 'assets/[name]-[hash][extname]',
        },
      },
    },
    // The workers. The engine's (plan #68 C1 §3.5): ES modules named
    // `dash-engine-<mode>-[name]-[hash].js` (plan #68 C2d2: `mt` for the render and pool workers,
    // `st` for the ST render worker). The application workers (ADR-0042 decision 6, the bundles of
    // `src/workers/urls.ts`): `app-[name]-[hash].js`, counted with the other application assets,
    // never in the engine rows. A chunk is the engine's when it holds an engine module.
    worker: {
      format: 'es',
      // `slimPackages` too: the importer parses Markdown (#888).
      plugins: () => [engine(root), moduleIds.worker(), slimPackages(root)],
      rolldownOptions: {
        output: {
          entryFileNames: (c) =>
            isEngineChunk(c.moduleIds)
              ? `assets/${enginePrefix(c.moduleIds)}[name]-[hash].js`
              : 'assets/app-[name]-[hash].js',
          chunkFileNames: (c) =>
            isEngineChunk(c.moduleIds)
              ? `assets/${enginePrefix(c.moduleIds)}[hash].js`
              : 'assets/app-[hash].js',
          assetFileNames: (a) =>
            a.names.some((n) => n.endsWith('.wasm'))
              ? wasmName(a.names)
              : 'assets/dash-engine-[hash][extname]',
        },
      },
    },
    server: {
      port: 5173,
      strictPort: true,
      headers: devHeaders,
      proxy: { '/api': bff, '/auth': bff },
      // The tests import the shared wire fixtures (plan #62: golden frames, step cases) with ?raw.
      fs: { allow: [root, `${root}../wire`] },
    },
    preview: {
      port: 4173,
      strictPort: true,
      headers: { ...productionHeaders },
    },
  };
}

export default defineConfig(clientConfig((r) => dashEngine({ root: r })));

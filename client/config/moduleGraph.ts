/**
 * `dash-module-ids` (plan #198 Part 2a §3.6; review r1): the module graph of a browser build, for
 * `scripts/check-bundle-modules.ts` (`ci:dep-audit`). After the build is written, it records
 * `{chunkFile: moduleIds}` for every chunk of the main bundle **and** of every worker bundle that
 * Vite builds separately (the engine's workers), in
 * `<cacheRoot>/<basename(outDir)>/modules.json`. The file is outside every output directory, so the
 * signed asset set is unchanged, and each output directory has its own file.
 *
 * Two views (#752 review r1): `modules.json` lists every module of each chunk, as the bundler
 * records it, for the import and forbidden-module rules (an empty `__vite-browser-external`
 * stand-in included); `rendered.json` lists only the modules that render code, for the rules about
 * shipped code: a module the bundler tree-shook to nothing (the http build's `StubApi`, whose only
 * use is behind the build-time API mode) is in no file the browser loads.
 *
 * Use: `main` in `plugins`, `worker()` in `worker.plugins`. Worker bundles are generated before the
 * main bundle is written; their chunk files keep their names when Vite emits them as assets.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Plugin, Rolldown } from 'vite';

export type ModuleGraph = Record<string, string[]>;

export interface ModuleGraphPlugins {
  main: Plugin;
  worker: () => Plugin;
}

/** The chunk's modules that render code; a module without rendering information is kept. */
function renderedIds(out: Rolldown.OutputChunk): string[] {
  return out.moduleIds.filter((id) => (out.modules[id]?.renderedLength ?? 1) > 0);
}

export function moduleGraphPlugins(
  cacheRoot: string,
  onGraph?: (outDir: string, graph: ModuleGraph) => void,
): ModuleGraphPlugins {
  let workers: ModuleGraph = {};
  let workersRendered: ModuleGraph = {};
  const main: Plugin = {
    name: 'dash-module-ids',
    apply: 'build',
    buildStart() {
      workers = {};
      workersRendered = {};
    },
    writeBundle(options, bundle) {
      const graph: ModuleGraph = {};
      const rendered: ModuleGraph = {};
      for (const [file, out] of Object.entries(bundle)) {
        if (out.type !== 'chunk') continue;
        graph[file] = [...out.moduleIds];
        rendered[file] = renderedIds(out);
      }
      for (const [file, ids] of Object.entries(workers)) graph[file] = ids;
      for (const [file, ids] of Object.entries(workersRendered)) rendered[file] = ids;
      const outDir = basename(options.dir ?? 'dist');
      const dir = join(cacheRoot, outDir);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'modules.json'), `${JSON.stringify(graph, null, 1)}\n`);
      writeFileSync(join(dir, 'rendered.json'), `${JSON.stringify(rendered, null, 1)}\n`);
      onGraph?.(outDir, graph);
    },
  };
  const worker = (): Plugin => ({
    name: 'dash-module-ids-worker',
    apply: 'build',
    generateBundle(_options, bundle) {
      for (const [file, out] of Object.entries(bundle)) {
        if (out.type !== 'chunk') continue;
        workers[file] = [...out.moduleIds];
        workersRendered[file] = renderedIds(out);
      }
    },
  });
  return { main, worker };
}

/**
 * unit:bundle-modules (workers; plan #198 Part 2a §3.6, review r1): `dash-module-ids` records the
 * chunks of the separately built worker bundles too, so `check-bundle-modules.ts` sees a forbidden
 * module that only a worker holds. A module that renders no code is in the full graph
 * (`modules.json`, for the import and forbidden-module rules) but not in the rendered view
 * (`rendered.json`, for the shipped-code rules of #752): `module-graph/empty-external.json`.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';
import { forbiddenModules } from '../scripts/lib/bundleModules.ts';
import { moduleGraphPlugins, type ModuleGraph } from './moduleGraph.ts';

const clientRoot = fileURLToPath(new URL('..', import.meta.url));
const probe = fileURLToPath(new URL('../scripts/__fixtures__/worker-probe/', import.meta.url));
const emptyExternal = fileURLToPath(
  new URL('../scripts/__fixtures__/module-graph/empty-external.json', import.meta.url),
);
const scratch = join(clientRoot, 'node_modules', '.cache', 'dash-test', 'module-graph');

describe('unit:bundle-modules (workers)', () => {
  it('a forbidden module held only by a worker is in the graph and found', async () => {
    rmSync(scratch, { recursive: true, force: true });
    const seen: ModuleGraph[] = [];
    const graphs = moduleGraphPlugins(join(scratch, 'cache'), (_dir, g) => seen.push(g));
    await build({
      configFile: false,
      root: clientRoot,
      logLevel: 'silent',
      plugins: [graphs.main],
      worker: { format: 'es', plugins: () => [graphs.worker()] },
      build: {
        outDir: join(scratch, 'worker-probe'),
        emptyOutDir: true,
        minify: false,
        modulePreload: { polyfill: false },
        rolldownOptions: { input: `${probe}entry.ts` },
      },
    });
    const file = join(scratch, 'cache', 'worker-probe', 'modules.json');
    expect(existsSync(file)).toBe(true);
    const graph = JSON.parse(readFileSync(file, 'utf8')) as ModuleGraph;
    expect(seen).toEqual([graph]);
    const workerChunks = Object.keys(graph).filter((k) =>
      (graph[k] ?? []).some((id) => id.endsWith('/worker-probe/worker.ts')),
    );
    expect(workerChunks).toHaveLength(1);
    const [workerChunk] = workerChunks;
    // The worker file named in the graph is the one written to the output directory.
    expect(existsSync(join(scratch, 'worker-probe', workerChunk ?? ''))).toBe(true);
    // A module that renders no code is in no chunk of the rendered view (#752).
    const rendered = JSON.parse(
      readFileSync(join(scratch, 'cache', 'worker-probe', 'rendered.json'), 'utf8'),
    ) as ModuleGraph;
    expect(
      Object.values(rendered)
        .flat()
        .some((id) => id.endsWith('/worker-probe/unused.ts')),
    ).toBe(false);
    const findings = forbiddenModules(graph);
    expect(findings.length).toBeGreaterThanOrEqual(1);
    expect(findings.every((f) => f.chunk === workerChunk)).toBe(true);
    rmSync(scratch, { recursive: true, force: true });
  }, 120_000);

  it('an empty browser-external stand-in: in the full graph and found, not in the rendered view', () => {
    rmSync(scratch, { recursive: true, force: true });
    const graphs = moduleGraphPlugins(join(scratch, 'cache'));
    // A written bundle whose stand-in for `node:stream` and tree-shaken StubApi render no code.
    const bundle = JSON.parse(readFileSync(emptyExternal, 'utf8')) as unknown;
    const hook = graphs.main.writeBundle as unknown as (
      this: unknown,
      options: { dir: string },
      bundle: unknown,
    ) => void;
    hook.call({}, { dir: join(scratch, 'empty-external') }, bundle);
    const read = (name: string) =>
      JSON.parse(
        readFileSync(join(scratch, 'cache', 'empty-external', name), 'utf8'),
      ) as ModuleGraph;
    const graph = read('modules.json');
    const rendered = read('rendered.json');
    expect(graph['assets/index-a1.js']).toEqual([
      '\0__vite-browser-external:node:stream',
      '/repo/client/src/api/StubApi.ts',
      '/repo/client/src/main.tsx',
    ]);
    expect(forbiddenModules(graph)).toEqual([
      expect.objectContaining({
        rule: 'forbidden-module',
        module: '\0__vite-browser-external:node:stream',
      }),
    ]);
    expect(rendered).toEqual({ 'assets/index-a1.js': ['/repo/client/src/main.tsx'] });
    rmSync(scratch, { recursive: true, force: true });
  });
});

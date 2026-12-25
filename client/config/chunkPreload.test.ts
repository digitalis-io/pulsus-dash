/**
 * unit:chunk-preload (build, #769): a build's `import()`s run `src/app/chunkPreload.ts`, with the
 * stylesheets of the chunk, in place of Vite's preload helper; a build that would keep Vite's fails.
 */
import { fileURLToPath } from 'node:url';
import { build, type Plugin, type Rolldown } from 'vite';
import { describe, expect, it } from 'vitest';
import { chunkPreload } from './chunkPreload.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const HELPER = /\/src\/app\/chunkPreload\.ts$/;

async function chunks(entry: string, plugins: Plugin[]): Promise<Rolldown.OutputChunk[]> {
  const out = (await build({
    configFile: false,
    root,
    logLevel: 'silent',
    plugins,
    build: {
      write: false,
      minify: false,
      modulePreload: { polyfill: false },
      rolldownOptions: { input: `${root}scripts/__fixtures__/chunk-preload/${entry}` },
    },
  })) as Rolldown.RolldownOutput;
  return out.output.filter((o) => o.type === 'chunk');
}

describe('unit:chunk-preload (build)', () => {
  it("replaces Vite's preload helper, and is given the chunk's stylesheets", async () => {
    const all = await chunks('entry.ts', [chunkPreload(root)]);
    const code = all.map((c) => c.code).join('\n');
    expect(all.flatMap((c) => c.moduleIds).filter((id) => HELPER.test(id))).toHaveLength(1);
    expect(code).not.toContain('vite:preloadError');
    expect(code).toMatch(/__vite__mapDeps=.*"assets\/page-[^"]+\.css"/);
  });

  it('a build without on-demand chunks needs no helper', async () => {
    const all = await chunks('static.ts', [chunkPreload(root)]);
    expect(all.flatMap((c) => c.moduleIds).some((id) => HELPER.test(id))).toBe(false);
  });

  it("a build that keeps Vite's helper fails", async () => {
    const plugin = chunkPreload(root);
    delete plugin.load;
    await expect(chunks('entry.ts', [plugin])).rejects.toThrow(/preload helper/);
  });
});

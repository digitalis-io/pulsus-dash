/**
 * Every `import()` of a build runs `src/app/chunkPreload.ts` in place of Vite's preload helper
 * (#769), which never requests a failed stylesheet again. Vite wraps each import as
 * `__vitePreload(() => import(…), [the chunk's files])` and serves the function from a virtual module;
 * this plugin serves ours under the same id. If a Vite update moves the helper, the build fails.
 */
import type { Plugin } from 'vite';

const VITE_HELPER = '\0vite/preload-helper.js';

export function chunkPreload(root: string): Plugin {
  const ours = `${root}src/app/chunkPreload.ts`;
  return {
    name: 'dash-chunk-preload',
    apply: 'build',
    enforce: 'pre',
    load(id) {
      if (id !== VITE_HELPER) return null;
      return `export { preloadChunk as __vitePreload } from ${JSON.stringify(ours)};`;
    },
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter((o) => o.type === 'chunk');
      if (
        chunks.some((c) => c.dynamicImports.length > 0) &&
        !chunks.some((c) => c.moduleIds.includes(ours))
      ) {
        this.error(`Vite's preload helper is not ${VITE_HELPER.slice(1)}: ${ours} is not in use`);
      }
    },
  };
}

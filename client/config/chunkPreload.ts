import type { Plugin } from 'vite';

/** Stub (#769): leaves Vite's helper in place. */
export function chunkPreload(root: string): Plugin {
  void root;
  return { name: 'dash-chunk-preload', apply: 'build' };
}

/**
 * Package code the app cannot reach, left out of a build (#777, #810). A package's entry pulls in modules
 * whose use depends on an option the app never sets, so tree-shaking keeps them; each entry below
 * swaps such a module for a stand-in in `src/slim/`, or for the copy already bundled.
 * `scripts/lib/bundleRoom.ts` fails a build that holds the code again, for example after an update
 * that moves a file. The dev server and the unit tests load the packages whole.
 */
import type { Plugin } from 'vite';

interface Swap {
  /** The import as the package writes it. */
  readonly source: RegExp;
  /** The importing file. */
  readonly importer: RegExp;
  /** The stand-in, relative to the client root. */
  readonly to: string;
}

const PROMQL = /\/node_modules\/@prometheus-io\/codemirror-promql\/dist\/esm\//;

export const SWAPS: readonly Swap[] = [
  {
    source: /(?:^|\/)createCalendar\.mjs$/,
    importer: /\/node_modules\/@internationalized\/date\/dist\//,
    to: 'src/slim/createCalendar.ts',
  },
  { source: /\/client\/prometheus$/, importer: PROMQL, to: 'src/slim/promqlClient.ts' },
  { source: /^\.\/lint$/, importer: PROMQL, to: 'src/slim/promqlLint.ts' },
  {
    // react-resizable requires the CommonJS build beside react-grid-layout's ES module one.
    source: /^react-draggable$/,
    importer: /\/node_modules\/react-resizable\//,
    to: 'node_modules/react-draggable/build/cjs/cjs.mjs',
  },
  {
    source: /^\.\/build\/ResizableBox$/,
    importer: /\/node_modules\/react-resizable\/index\.js$/,
    to: 'src/slim/resizableBox.ts',
  },
  {
    source: /^\.\/propTypes$/,
    importer: /\/node_modules\/react-resizable\/build\//,
    to: 'src/slim/resizablePropTypes.ts',
  },
  {
    source: /^\.\/render\/(?:html|xml)\.js$/,
    importer: /\/node_modules\/commonmark\/lib\//,
    to: 'src/slim/commonmarkRenderer.ts',
  },
];

/**
 * The stub API isn't in the `http` build. Nothing calls it there, and its code goes by itself, but what it imports counted as
 * imported by the start all the same, and stayed in the initial chunk for the pages that share it: all rules of boards did.
 */
const STUB_API = { source: /\/StubApi$/, to: 'src/slim/stubApi.ts' };

export function slimPackages(root: string): Plugin {
  let isHttp = false;
  return {
    name: 'dash-slim-packages',
    apply: 'build',
    enforce: 'pre',
    configResolved(config) {
      isHttp = config.env['VITE_API_MODE'] === 'http';
    },
    resolveId(source, importer) {
      if (importer === undefined) return null;
      if (isHttp && STUB_API.source.test(source)) return `${root}${STUB_API.to}`;
      const swap = SWAPS.find((s) => s.source.test(source) && s.importer.test(importer));
      return swap === undefined ? null : `${root}${swap.to}`;
    },
  };
}

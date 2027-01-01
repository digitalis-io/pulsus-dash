/**
 * unit:bundle-modules (plan #198 Part 2a §3.6, §5; ADR-0024 §4): no chunk of a build holds
 * `minimist`, a Node built-in (also as Vite's browser-external id) or `SAXParser`'s entry. Part 3a
 * (§3.4; ADR-0014 §8): no Markdown module is in the static closure of `index.html` or `BoardPage`,
 * and the check fails closed on a manifest it cannot follow.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  duplicatePackages,
  forbiddenModules,
  geoInRoute,
  markdownInRoute,
  onDemandInRoute,
  parseManifest,
  stubInProduction,
  type Manifest,
} from './lib/bundleModules.ts';

const clientRoot = fileURLToPath(new URL('..', import.meta.url));
const fixtures = fileURLToPath(new URL('./__fixtures__/bundle-modules/', import.meta.url));

function graph(name: string): Record<string, string[]> {
  return JSON.parse(readFileSync(`${fixtures}${name}/modules.json`, 'utf8')) as Record<
    string,
    string[]
  >;
}

function manifest(name: string) {
  const m = parseManifest(
    JSON.parse(readFileSync(`${fixtures}${name}/.vite/manifest.json`, 'utf8')) as unknown,
  );
  if (m === null) throw new Error(`${name}: not a manifest`);
  return m;
}

/** The CLI on fixture builds: each name is an output directory under the fixtures. */
function cli(...dirs: string[]): { status: number | null; stderr: string } {
  const r = spawnSync(
    process.execPath,
    ['scripts/check-bundle-modules.ts', '--cache', fixtures, ...dirs.map((d) => `${fixtures}${d}`)],
    { cwd: clientRoot, encoding: 'utf8' },
  );
  return { status: r.status, stderr: r.stderr };
}

const BAD: [string, string, string][] = [
  ['minimist', 'assets/text-c3.js', '/repo/client/node_modules/minimist/index.js'],
  ['node-stream', 'assets/index-a1.js', 'node:stream'],
  ['nul-node', 'assets/text-c3.js', '\0node:stream'],
  ['browser-external', 'assets/index-a1.js', '__vite-browser-external:node:stream'],
  ['browser-external-nul', 'assets/text-c3.js', '\0__vite-browser-external:node:stream'],
  ['sax-index', 'assets/text-c3.js', '/repo/client/node_modules/parse5-sax-parser/dist/index.js'],
  // A worker chunk of the engine (review r1): the main bundle is clean.
  [
    'worker',
    'assets/dash-engine-render.worker-d4.js',
    '\0__vite-browser-external:node:worker_threads',
  ],
];

describe('unit:bundle-modules', () => {
  it('clean → no finding and exit 0; a missing graph → exit 2', () => {
    expect(forbiddenModules(graph('clean'))).toEqual([]);
    expect(cli('clean').status).toBe(0);
    const missing = cli('clean', 'no-such-build');
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('no-such-build');
  });

  for (const [name, chunk, module] of BAD) {
    it(`${name} → one forbidden-module naming the chunk and module, exit 1`, () => {
      const f = forbiddenModules(graph(name));
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ rule: 'forbidden-module', chunk, module });
      const r = cli(name);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('error[forbidden-module]');
      expect(r.stderr).toContain(chunk);
    });
  }

  it('checks every named build: one bad build fails the run', () => {
    expect(cli('clean', 'minimist').status).toBe(1);
  });
});

const MARKDOWN_BAD: [string, string, Record<string, string>][] = [
  [
    'markdown-in-route',
    'markdown-in-route',
    { chunk: 'assets/shared-s2.js', module: '/repo/client/node_modules/commonmark/lib/index.js' },
  ],
  ['no-route-root', 'missing-route-root', { subject: 'src/pages/board/BoardPage.tsx' }],
  ['bad-import', 'bad-manifest-import', { subject: '_gone.js' }],
  ['unmapped-chunk', 'unmapped-chunk', { chunk: 'assets/BoardPage-b1.js' }],
  ['no-markdown-entry', 'missing-markdown-entry', { subject: 'src/widgets/text/TextMarkdown.tsx' }],
  [
    'markdown-entry-static',
    'missing-markdown-entry',
    { subject: 'src/widgets/text/TextMarkdown.tsx' },
  ],
  [
    'markdown-entry-empty',
    'missing-markdown-entry',
    { chunk: 'assets/TextMarkdown-m1.js', subject: 'src/widgets/text/TextMarkdown.tsx' },
  ],
];

describe('unit:bundle-modules (Markdown in the route, plan #198 Part 3a §3.4)', () => {
  it('Markdown reached only through dynamic imports → no finding, exit 0', () => {
    expect(markdownInRoute(manifest('markdown-lazy'), graph('markdown-lazy'))).toEqual([]);
    expect(markdownInRoute(manifest('clean'), graph('clean'))).toEqual([]);
    expect(cli('markdown-lazy').status).toBe(0);
  });

  for (const [name, rule, at] of MARKDOWN_BAD) {
    it(`${name} → exactly one ${rule}, exit 1`, () => {
      const f = markdownInRoute(manifest(name), graph(name));
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ rule, ...at });
      const r = cli(name);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`error[${rule}]`);
    });
  }

  it('a build without a manifest → exit 2', () => {
    const r = cli('no-manifest');
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('manifest');
  });
});

describe('unit:bundle-modules (geo in the route, plan #234 Part 3 §4.8)', () => {
  it('clean: the geo host and scene are dynamic entries, targets and the model in the board route → none', () => {
    expect(geoInRoute(manifest('clean'), graph('clean'))).toEqual([]);
    expect(geoInRoute(manifest('markdown-lazy'), graph('markdown-lazy'))).toEqual([]);
    expect(geoInRoute(manifest('geo-targets-in-board'), graph('geo-targets-in-board'))).toEqual([]);
    expect(cli('clean').status).toBe(0);
    expect(cli('geo-targets-in-board').status).toBe(0);
  });

  const GEO_BAD: [string, string, Record<string, string>][] = [
    [
      'geo-in-index',
      'geo-in-route',
      { chunk: 'assets/index-a1.js', module: '/repo/client/src/vis/geo/frame.ts' },
    ],
    [
      'geo-frame-in-board',
      'geo-in-route',
      { chunk: 'assets/ChartFrame-c1.js', module: '/repo/client/src/vis/geo/frame.ts' },
    ],
    [
      'geo-targets-in-list',
      'geo-in-route',
      { chunk: 'assets/BoardsPage-l1.js', module: '/repo/client/src/vis/geo/targets.ts' },
    ],
    ['geo-entry-static', 'missing-geo-entry', { subject: 'src/charts/GeoMapFrame.tsx' }],
  ];
  for (const [name, rule, at] of GEO_BAD) {
    it(`${name} → exactly one ${rule}, exit 1`, () => {
      const f = geoInRoute(manifest(name), graph(name));
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ rule, ...at });
      const r = cli(name);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`error[${rule}]`);
    });
  }

  it('fails closed: a missing root or an unmapped chunk is a finding', () => {
    expect(geoInRoute(manifest('no-route-root'), graph('no-route-root'))).toEqual(
      expect.arrayContaining([expect.objectContaining({ rule: 'missing-route-root' })]),
    );
    expect(geoInRoute(manifest('unmapped-chunk'), graph('unmapped-chunk'))).toEqual(
      expect.arrayContaining([expect.objectContaining({ rule: 'unmapped-chunk' })]),
    );
  });
});

/** #752: a board build whose route reaches `extra` through a static shared chunk. */
function boardBuild(
  extra: readonly string[],
  dev = false,
): {
  manifest: Manifest;
  chunks: Record<string, string[]>;
} {
  const manifest: Manifest = {
    'index.html': {
      file: 'assets/index-a1.js',
      isEntry: true,
      dynamicImports: ['src/pages/board/BoardPage.tsx', 'src/pages/board/PanelEditor.tsx'],
    },
    'src/pages/board/BoardPage.tsx': {
      file: 'assets/BoardPage-b1.js',
      isDynamicEntry: true,
      imports: ['index.html', '_shared-s1.js'],
      dynamicImports: ['src/pages/board/PanelEditor.tsx'],
    },
    '_shared-s1.js': { file: 'assets/shared-s1.js', imports: ['index.html'] },
    'src/pages/board/PanelEditor.tsx': {
      file: 'assets/PanelEditor-e1.js',
      isDynamicEntry: true,
      imports: ['index.html', '_shared-s1.js'],
    },
    ...(dev ? { 'src/dev/GalleryPage.tsx': { file: 'assets/GalleryPage-d1.js' } } : {}),
  };
  const chunks: Record<string, string[]> = {
    'assets/index-a1.js': ['/repo/client/index.html', '/repo/client/src/main.tsx'],
    'assets/BoardPage-b1.js': [
      '/repo/client/src/pages/board/BoardPage.tsx',
      '/repo/client/src/editor/lang/index.ts',
    ],
    'assets/shared-s1.js': ['/repo/client/src/boards/spec.ts', ...extra],
    'assets/PanelEditor-e1.js': [
      '/repo/client/src/pages/board/PanelEditor.tsx',
      '/repo/client/src/editor/editor.ts',
      '/repo/client/src/logs/LogStream.tsx',
      '/repo/client/src/pages/alerts/SeriesMatcher.tsx',
    ],
    'assets/GalleryPage-d1.js': ['/repo/client/src/dev/GalleryPage.tsx'],
  };
  return { manifest, chunks };
}

describe('unit:bundle-modules (on demand in the board route, #752)', () => {
  it('editors, the log stream and alert editing behind dynamic imports → no finding', () => {
    const b = boardBuild([]);
    expect(onDemandInRoute(b.manifest, b.chunks)).toEqual([]);
    // The fixture builds have none of them.
    expect(onDemandInRoute(manifest('clean'), graph('clean'))).toEqual([]);
    // The language registry, its types and a language's scanner (`src/data/logCount.ts`) may be.
    const shared = boardBuild([
      '/repo/client/src/editor/lang/index.ts',
      '/repo/client/src/editor/lang/types.ts',
      '/repo/client/src/editor/lang/logql/lexer.ts',
      '/repo/client/src/editor/lang/logql/grammar.ts',
    ]);
    expect(onDemandInRoute(shared.manifest, shared.chunks)).toEqual([]);
  });

  it.each([
    ['the log stream', '/repo/client/src/logs/LogStream.tsx'],
    ['the query editor', '/repo/client/src/editor/editor.ts'],
    ['a query language', '/repo/client/src/editor/lang/promql/promql.ts'],
    ['the panel editor', '/repo/client/src/pages/board/PanelEditor.tsx'],
    ['the widget editor', '/repo/client/src/pages/board/WidgetEditor.tsx'],
    ['the alert window', '/repo/client/src/pages/board/PanelAlertEditor.tsx'],
    ['a link dialog', '/repo/client/src/pages/board/LinkDriftDialog.tsx'],
    ['the promote dialog', '/repo/client/src/pages/board/PromoteThresholdsDialog.tsx'],
    ['an alert page module', '/repo/client/src/pages/alerts/SeriesMatcher.tsx'],
  ])('%s in a static chunk of the board route → one on-demand-in-route', (_what, module) => {
    const { manifest, chunks } = boardBuild([module]);
    const f = onDemandInRoute(manifest, chunks);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({
      rule: 'on-demand-in-route',
      chunk: 'assets/shared-s1.js',
      module,
    });
  });

  it.each(['/repo/client/src/i18n/messages.en-GB.ts', '/repo/client/src/styles/tokens.ts'])(
    '%s is for the pages: a board may import it, the initial JS may not',
    (module) => {
      const { manifest, chunks } = boardBuild([module]);
      expect(onDemandInRoute(manifest, chunks)).toEqual([]);
      const start = manifest['index.html']?.file ?? '';
      const merged = { ...chunks, [start]: [...(chunks[start] ?? []), module] };
      expect(onDemandInRoute(manifest, merged)).toEqual([
        expect.objectContaining({ rule: 'on-demand-in-route', chunk: start, module }),
      ]);
    },
  );

  it('fails closed: a missing root or an unmapped chunk is a finding', () => {
    const { manifest, chunks } = boardBuild([]);
    const noRoot = Object.fromEntries(
      Object.entries(manifest).filter(([k]) => k !== 'src/pages/board/BoardPage.tsx'),
    );
    expect(onDemandInRoute(noRoot, chunks)).toEqual([
      expect.objectContaining({ rule: 'missing-route-root' }),
    ]);
    const partial = Object.fromEntries(
      Object.entries(chunks).filter(([k]) => k !== 'assets/shared-s1.js'),
    );
    expect(onDemandInRoute(manifest, partial)).toEqual([
      expect.objectContaining({ rule: 'unmapped-chunk', chunk: 'assets/shared-s1.js' }),
    ]);
  });
});

describe('unit:bundle-modules (no stub API in a production build, #752)', () => {
  it('a production build without the StubApi → none; the stub build may hold it', () => {
    const clean = boardBuild([]);
    expect(stubInProduction(clean.manifest, clean.chunks)).toEqual([]);
    const dev = boardBuild(['/repo/client/src/api/StubApi.ts'], true);
    expect(stubInProduction(dev.manifest, dev.chunks)).toEqual([]);
  });

  it.each(['/repo/client/src/api/StubApi.ts', '/repo/client/src/api/stubData.ts'])(
    'a production build holding %s → one stub-in-production',
    (module) => {
      const { manifest, chunks } = boardBuild([module]);
      expect(stubInProduction(manifest, chunks)).toEqual([
        expect.objectContaining({
          rule: 'stub-in-production',
          chunk: 'assets/shared-s1.js',
          module,
        }),
      ]);
    },
  );
});

describe('unit:bundle-modules (one copy of each package, #752)', () => {
  it('each package from one directory → none', () => {
    expect(duplicatePackages(graph('clean'))).toEqual([]);
    expect(
      duplicatePackages({
        'assets/a.js': ['/repo/client/node_modules/entities/dist/decode.js'],
        'assets/b.js': ['/repo/client/node_modules/entities/dist/index.js'],
      }),
    ).toEqual([]);
  });

  it('a nested second copy → one duplicate-package naming both directories', () => {
    const f = duplicatePackages({
      'assets/TextMarkdown-m1.js': [
        '/repo/client/node_modules/commonmark/lib/index.js',
        '/repo/client/node_modules/commonmark/node_modules/entities/lib/decode.js',
        '/repo/client/node_modules/commonmark/node_modules/entities/lib/index.js',
      ],
      'assets/findIframes-f1.js': ['/repo/client/node_modules/entities/dist/decode.js'],
      'assets/index-a1.js': ['/repo/client/node_modules/@scope/pkg/index.js'],
    });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ rule: 'duplicate-package', module: 'entities' });
    expect(f[0]?.message).toContain('/repo/client/node_modules/entities');
    expect(f[0]?.message).toContain('/repo/client/node_modules/commonmark/node_modules/entities');
  });
});

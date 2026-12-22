/**
 * `ci:dep-audit (module graph)` (plan #198 Part 2a §3.6; ADR-0024 §4): for each named output
 * directory, reads the module graph that the `dash-module-ids` Vite plugin wrote for it,
 * `node_modules/.cache/dash-build/<basename(outDir)>/modules.json`, and fails on any chunk that holds
 * `minimist`, a Node built-in or `SAXParser` (`scripts/lib/bundleModules.ts`). Then (plan #198
 * Part 3a §3.4) it reads `<outDir>/.vite/manifest.json` and applies the Markdown rules: no Markdown
 * module in the static closure of `index.html` or the board route, and the Markdown entry its own
 * dynamic chunk; a closure it cannot follow is a finding. Then the geo rule (plan #234 Part 3 §4.8):
 * nothing geo in the initial closure, only the targets and the Inspector's model in the board route,
 * and the geomap host and scene as dynamic entries. Then (#752) no on-demand module (the log stream,
 * the query editor, the panel and widget editors, alert editing) in the static closure of
 * `index.html` or the board route, no StubApi in a production build, and one directory per npm
 * package; these three read the rendered view (`rendered.json`), the others the full graph. Last
 * (#777, `scripts/lib/bundleRoom.ts`): no package code the app cannot reach, no `src/dev/` module in
 * a production build and no long CSS module class name.
 *
 * Usage: node scripts/check-bundle-modules.ts [--cache <dir>] <outDir>…
 * Exit: 0 no findings, 1 findings, 2 a graph or manifest is missing or unreadable (the build was not
 * made).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  duplicatePackages,
  forbiddenModules,
  geoInRoute,
  markdownInRoute,
  onDemandInRoute,
  parseGraph,
  parseManifest,
  stubInProduction,
  type DuplicatePackageFinding,
  type GeoFinding,
  type MarkdownFinding,
  type ModuleFinding,
  type OnDemandFinding,
  type StubFinding,
} from './lib/bundleModules.ts';
import {
  devInProduction,
  styleFindings,
  unusedPackageCode,
  type RoomFinding,
} from './lib/bundleRoom.ts';
import { InputError, readJson, runCli } from './lib/report.ts';

const CLIENT_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const DEFAULT_CACHE = join(CLIENT_ROOT, 'node_modules', '.cache', 'dash-build');

type BundleFinding =
  | ModuleFinding
  | MarkdownFinding
  | GeoFinding
  | OnDemandFinding
  | StubFinding
  | DuplicatePackageFinding
  | RoomFinding;

export function checkBundleModules(cache: string, outDirs: readonly string[]): BundleFinding[] {
  if (outDirs.length === 0) throw new InputError('name at least one output directory');
  const out: BundleFinding[] = [];
  for (const dir of outDirs) {
    const name = basename(dir);
    const file = join(cache, name, 'modules.json');
    const graph = parseGraph(readJson(file));
    if (graph === null) throw new InputError(`${file} is not a {chunk: moduleIds} graph`);
    // The shipped-code rules (#752) read the rendered view; a build without one (older than #752,
    // the fixtures) falls back to the full graph, which holds more.
    const renderedFile = join(cache, name, 'rendered.json');
    const rendered = existsSync(renderedFile) ? parseGraph(readJson(renderedFile)) : graph;
    if (rendered === null)
      throw new InputError(`${renderedFile} is not a {chunk: moduleIds} graph`);
    const renderedName = rendered === graph ? `${name}/modules.json` : `${name}/rendered.json`;
    out.push(...forbiddenModules(graph, `${name}/modules.json`));
    out.push(...duplicatePackages(rendered, renderedName));
    const manifestFile = join(dir, '.vite', 'manifest.json');
    const manifest = parseManifest(readJson(manifestFile));
    if (manifest === null) throw new InputError(`${manifestFile} is not a Vite manifest`);
    out.push(...markdownInRoute(manifest, graph, `${name}/.vite/manifest.json`));
    out.push(...geoInRoute(manifest, graph, `${name}/.vite/manifest.json`));
    out.push(...onDemandInRoute(manifest, rendered, `${name}/.vite/manifest.json`));
    out.push(...stubInProduction(manifest, rendered, renderedName));
    out.push(...unusedPackageCode(rendered, renderedName));
    out.push(...devInProduction(manifest, rendered, renderedName));
    const files = readdirSync(dir, { recursive: true, encoding: 'utf8' });
    out.push(...styleFindings(files, (f) => readFileSync(join(dir, f), 'utf8')));
  }
  return out;
}

if (import.meta.main) {
  await runCli(() => {
    const args = process.argv.slice(2);
    let cache = DEFAULT_CACHE;
    const i = args.indexOf('--cache');
    if (i >= 0) {
      cache = args[i + 1] ?? '';
      args.splice(i, 2);
    }
    return checkBundleModules(cache, args);
  });
}

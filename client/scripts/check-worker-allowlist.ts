/**
 * `ci:worker-allowlist` (ADR-0042 decision 3, T05 §7.1, T18-005, T03-026): every worker of a build
 * is on exactly one Trusted Types worker list.
 *
 * - The lists are the `?worker&url` imports of `src/engine/wasm/workerUrls.ts` (the engine's,
 *   `pulsus-engine`) and `src/workers/urls.ts` (the application's, `pulsus-app-workers`). A worker
 *   on both is `worker-on-both-lists`.
 * - Every `src/**\/*.worker.ts` is on one list (`worker-unlisted`).
 * - For each named output directory, the build's module graph
 *   (`node_modules/.cache/dash-build/<basename(outDir)>/modules.json`, written by `dash-module-ids`
 *   with every worker bundle) holds exactly the listed workers as entries: a built worker on no
 *   list is `worker-unlisted`, a listed worker not built is `worker-not-built`.
 * - An application worker's bundle is `assets/app-*` and never `dash-engine-*`
 *   (`app-worker-name`); an engine worker's is `assets/dash-engine-*` (`engine-worker-name`).
 * - No worker chunk (one holding a worker entry, or any `assets/app-*` chunk) holds the message
 *   catalogue (`src/i18n/messages.*` or `src/i18n/t.ts`): workers return data and catalogue ids,
 *   and the main thread resolves the text (`worker-catalogue`, ADR-0042; it keeps the application
 *   workers inside the "all client assets except the engine" budget).
 *
 * Every finding names the worker's source file (`src/…`). Usage:
 *   node scripts/check-worker-allowlist.ts [--src <dir>] [--cache <dir>] <outDir>…
 * Exit: 0 no findings, 1 findings, 2 a list or graph is missing or unreadable.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGraph } from './lib/bundleModules.ts';
import { InputError, readJson, runCli, type Finding } from './lib/report.ts';

const CLIENT_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const DEFAULT_SRC = join(CLIENT_ROOT, 'src');
export const DEFAULT_CACHE = join(CLIENT_ROOT, 'node_modules', '.cache', 'dash-build');

/** The two lists, relative to `src/`. */
export const ENGINE_LIST = 'engine/wasm/workerUrls.ts';
export const APP_LIST = 'workers/urls.ts';

/** A `?worker&url` import or re-export: its relative path. */
const WORKER_URL_IMPORT = /\bfrom\s+['"](\.{1,2}\/[^'"?]+)\?worker&url['"]/g;
/** The message catalogue's modules, which no worker chunk may hold. */
const CATALOGUE_ID = /\/client\/src\/i18n\/(?:messages\.[^/?\0]+|t)\.ts$/;
/** A worker entry module id in a build graph: `…/client/src/<path>.worker.ts`, no query. */
const WORKER_ID = /\/client\/src\/((?:[^/?\0]+\/)*[^/?\0]+\.worker\.ts)$/;

const toPosix = (p: string): string => p.split(sep).join('/');

/** The workers `list` (relative to `src`) names, relative to `src`. */
function readList(src: string, list: string): string[] {
  let text: string;
  try {
    text = readFileSync(join(src, list), 'utf8');
  } catch {
    throw new InputError(`cannot read src/${list}`);
  }
  const dir = posix.dirname(list);
  return [...text.matchAll(WORKER_URL_IMPORT)].map((m) => posix.join(dir, m[1] ?? ''));
}

/** Every `*.worker.ts` under `src`, relative to it, sorted. */
function workerSources(src: string, dir = src, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) workerSources(src, p, out);
    else if (name.endsWith('.worker.ts')) out.push(toPosix(relative(src, p)));
  }
  return out.sort();
}

/** The worker entries of a build graph: worker (relative to `src`) → the chunk files holding it. */
function builtWorkers(graph: Readonly<Record<string, readonly string[]>>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [file, ids] of Object.entries(graph)) {
    for (const id of ids) {
      const w = WORKER_ID.exec(toPosix(id))?.[1];
      if (w === undefined) continue;
      out.set(w, [...(out.get(w) ?? []), file]);
    }
  }
  return out;
}

export function checkWorkerAllowlist(
  src: string,
  cache: string,
  outDirs: readonly string[],
): Finding[] {
  if (outDirs.length === 0) throw new InputError('name at least one output directory');
  const engine = new Set(readList(src, ENGINE_LIST));
  const app = new Set(readList(src, APP_LIST));
  const sources = workerSources(src);
  const out: Finding[] = [];
  const at = (w: string): string => `src/${w}`;
  for (const w of [...engine].filter((x) => app.has(x)).sort()) {
    out.push({
      rule: 'worker-on-both-lists',
      file: at(w),
      message: `on both src/${ENGINE_LIST} and src/${APP_LIST}: a worker is an engine worker (under src/engine/wasm/) or an application worker, never both (ADR-0042 decision 3)`,
    });
  }
  const listed = (w: string): boolean => engine.has(w) || app.has(w);
  for (const w of sources) {
    if (!listed(w)) {
      out.push({
        rule: 'worker-unlisted',
        file: at(w),
        message: `on neither worker list: add it to src/${APP_LIST} (application) or src/${ENGINE_LIST} (engine) (ADR-0042 decision 3)`,
      });
    }
  }
  for (const dir of outDirs) {
    const name = basename(dir);
    const file = join(cache, name, 'modules.json');
    const graph = parseGraph(readJson(file));
    if (graph === null) throw new InputError(`${file} is not a {chunk: moduleIds} graph`);
    const built = builtWorkers(graph);
    for (const [w, chunks] of [...built].sort(([a], [b]) => a.localeCompare(b))) {
      if (!listed(w)) {
        // An unlisted source is reported once above.
        if (!sources.includes(w)) {
          out.push({
            rule: 'worker-unlisted',
            file: at(w),
            subject: chunks.join(', '),
            message: `${name}: built as ${chunks.join(', ')} but on neither worker list (ADR-0042 decision 3)`,
          });
        }
        continue;
      }
      for (const chunk of chunks) {
        if (app.has(w) && (!chunk.startsWith('assets/app-') || chunk.includes('dash-engine-'))) {
          out.push({
            rule: 'app-worker-name',
            file: at(w),
            subject: chunk,
            message: `${name}: an application worker is built as ${chunk}, not assets/app-*, so it would count as an engine chunk (ADR-0042 decision 6)`,
          });
        } else if (engine.has(w) && !app.has(w) && !chunk.startsWith('assets/dash-engine-')) {
          out.push({
            rule: 'engine-worker-name',
            file: at(w),
            subject: chunk,
            message: `${name}: an engine worker is built as ${chunk}, not assets/dash-engine-* (ADR-0033)`,
          });
        }
      }
    }
    for (const [chunk, ids] of Object.entries(graph).sort(([a], [b]) => a.localeCompare(b))) {
      const entries = ids
        .map((id) => WORKER_ID.exec(toPosix(id))?.[1])
        .filter((w) => w !== undefined);
      if (entries.length === 0 && !chunk.startsWith('assets/app-')) continue;
      const catalogue = ids.map(toPosix).find((id) => CATALOGUE_ID.test(id));
      if (catalogue === undefined) continue;
      const where = catalogue.slice(catalogue.lastIndexOf('/client/') + '/client/'.length);
      out.push({
        rule: 'worker-catalogue',
        file: entries[0] === undefined ? chunk : at(entries[0]),
        subject: chunk,
        message: `${name}: the worker chunk ${chunk} holds the message catalogue (${where}): resolve text on the main thread and send the worker data or catalogue ids (ADR-0042)`,
      });
    }
    for (const w of [...new Set([...engine, ...app])].sort()) {
      if (!built.has(w)) {
        out.push({
          rule: 'worker-not-built',
          file: at(w),
          message: `${name}: listed, but not a worker entry of the build's module graph`,
        });
      }
    }
  }
  return out;
}

if (import.meta.main) {
  await runCli(() => {
    const args = process.argv.slice(2);
    const option = (flag: string, fallback: string): string => {
      const i = args.indexOf(flag);
      if (i < 0) return fallback;
      const v = args[i + 1] ?? '';
      args.splice(i, 2);
      return v;
    };
    const src = option('--src', DEFAULT_SRC);
    const cache = option('--cache', DEFAULT_CACHE);
    return checkWorkerAllowlist(src, cache, args);
  });
}

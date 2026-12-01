/**
 * No worker entry may reach CSS or a DOM-only module through its static imports. In Vite dev a CSS
 * module's hot update runs `document` code inside the worker and throws (`document is not
 * defined`), and a production build would ship a stylesheet nobody can apply. The walk follows the
 * same static value imports the bundler follows; `import type` is erased and so is skipped.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = resolve(import.meta.dirname);

/** Value imports and re-exports, never `import type` / `export type`. */
const IMPORT = /^\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;

/** Packages that only work with a document: React renders into the DOM. */
const DOM_PACKAGES = new Set(['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime']);

/** Globals that do not exist in a dedicated worker. */
const DOM_GLOBAL =
  /(?<![.\w$])(?:document|localStorage|sessionStorage|matchMedia)\b|(?<![.\w$])window\s*\./;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (name.endsWith('.worker.ts')) out.push(p);
  }
  return out;
}

function resolveSpec(from: string, spec: string): string {
  if (!spec.startsWith('.')) return spec;
  const base = resolve(dirname(from), spec);
  for (const c of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) {
    try {
      if (statSync(c).isFile()) return c;
    } catch {
      // Not this candidate; try the next.
    }
  }
  return base;
}

/** The source without comments and string literals, so prose naming `document` is not a hit. */
function code(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, "''");
}

/** Every forbidden module a worker entry reaches, as `module <- importer`. */
function forbiddenImports(entry: string): string[] {
  const seen = new Map<string, string>();
  const stack: Array<[string, string]> = [[entry, '']];
  const bad: string[] = [];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [file, from] = next;
    if (seen.has(file)) continue;
    seen.set(file, from);
    const rel = (p: string): string => (p.startsWith('/') ? relative(SRC, p) : p);
    if (/\.css(?:\?|$)/.test(file)) {
      bad.push(`${rel(file)} (CSS) <- ${rel(from)}`);
      continue;
    }
    if (DOM_PACKAGES.has(file)) {
      bad.push(`${file} (DOM package) <- ${rel(from)}`);
      continue;
    }
    if (!file.startsWith('/')) continue;
    if (file.endsWith('.tsx')) bad.push(`${rel(file)} (component) <- ${rel(from)}`);
    const src = readFileSync(file, 'utf8');
    if (DOM_GLOBAL.test(code(src))) bad.push(`${rel(file)} (DOM global) <- ${rel(from)}`);
    for (const m of src.matchAll(IMPORT)) {
      const spec = m[1];
      if (spec !== undefined) stack.push([resolveSpec(file, spec), file]);
    }
  }
  return bad;
}

const WORKERS = walk(SRC).sort();

describe('worker import graphs', () => {
  it('finds the histogram and table workers', () => {
    const names = WORKERS.map((w) => relative(SRC, w));
    expect(names).toContain('vis/transforms/histogram.worker.ts');
    expect(names).toContain('vis/table/table.worker.ts');
  });

  it.each(WORKERS.map((w) => [relative(SRC, w), w]))(
    '%s imports no CSS and no DOM-only module',
    (_, entry) => {
      expect(forbiddenImports(entry)).toEqual([]);
    },
  );
});

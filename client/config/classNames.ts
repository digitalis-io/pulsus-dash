/**
 * Short CSS module class names in a build (#777): `_<module><n>`, where `<module>` is three base-36
 * digits hashed from the module's path and `<n>` numbers its classes in source order. Vite's default
 * (`_name_hash_line`) repeats each class's name in the stylesheet and in its map, about 11 KB of the
 * compressed total. The names are a pure function of the sources, so equal sources give equal
 * files. The dev server and the unit tests keep Vite's readable names.
 */
import { globSync } from 'node:fs';
import { relative, sep } from 'node:path';
import type { Plugin } from 'vite';

const DIGITS = 3;

/**
 * The Markdown renderer's module keeps each class's own name (`_flat_<module>_<n>`): the XSS corpus
 * run (`e2e/widgets.spec.ts`) reads the two names from the served stylesheet to tell the renderer's
 * own classes from injected ones.
 */
const NAMED = 'src/security/sanitise/markdown.module.css';

/** Three base-36 digits for a module path (FNV-1a). */
export function moduleTag(path: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < path.length; i++) h = Math.imul(h ^ path.charCodeAt(i), 0x01000193) >>> 0;
  return (h % 36 ** DIGITS).toString(36).padStart(DIGITS, '0');
}

/** Two modules with one tag would share class names: the build fails, naming both. */
export function assertDistinctTags(paths: readonly string[]): void {
  const seen = new Map<string, string>();
  for (const p of paths) {
    const tag = moduleTag(p);
    const other = seen.get(tag);
    if (other !== undefined) {
      throw new Error(`${other} and ${p} hash to one class-name tag (${tag}): rename one of them`);
    }
    seen.set(tag, p);
  }
}

/** A `generateScopedName` over modules under `root`. */
export function classNamer(root: string): (name: string, file: string) => string {
  const modules = new Map<string, Map<string, number>>();
  return (name, file) => {
    const path = relative(root, file.replace(/\?.*$/, '')).split(sep).join('/');
    let names = modules.get(path);
    if (names === undefined) {
      names = new Map<string, number>();
      modules.set(path, names);
    }
    let n = names.get(name);
    if (n === undefined) {
      n = names.size;
      names.set(name, n);
    }
    const tag = moduleTag(path);
    return path === NAMED ? `_${name}_${tag}_${String(n)}` : `_${tag}${n.toString(36)}`;
  };
}

export function shortClassNames(root: string): Plugin {
  return {
    name: 'dash-class-names',
    apply: 'build',
    config: () => ({ css: { modules: { generateScopedName: classNamer(root) } } }),
    buildStart() {
      const files = globSync('src/**/*.module.css', { cwd: root });
      assertDistinctTags(files.map((f) => f.split(sep).join('/')).sort());
    },
  };
}

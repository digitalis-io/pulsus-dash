/**
 * The rules that keep #777's savings (`check-bundle-modules.ts`): each names something a build
 * once shipped for nothing and must not ship again. The module rules read the rendered graph
 * (`rendered.json`), so a module tree-shaken to nothing is not a finding.
 */
import type { Manifest } from './bundleModules.ts';
import type { Finding } from './report.ts';

export interface RoomFinding extends Finding {
  rule: 'unused-package-code' | 'dev-in-production' | 'long-class-name';
}

/** Package code the app cannot reach; `config/slimPackages.ts` leaves it out. */
export const UNUSED_PACKAGE_CODE: readonly { readonly what: string; readonly re: RegExp }[] = [
  {
    what: "codemirror-promql's HTTP client or linter",
    re: /\/node_modules\/@prometheus-io\/codemirror-promql\/dist\/[^/]+\/(?:client|lint)\//,
  },
  { what: "that HTTP client's cache", re: /\/node_modules\/lru-cache\// },
  {
    what: 'a calendar other than the Gregorian',
    re: /\/node_modules\/@internationalized\/date\/dist\/.*\/calendars\/(?!GregorianCalendar\.)/,
  },
  {
    what: "react-draggable's CommonJS copy",
    re: /\/node_modules\/react-draggable\/build\/cjs\/(?:cjs|Draggable)\.js$/,
  },
  {
    what: "react-resizable's ResizableBox or prop types",
    re: /\/node_modules\/react-resizable\/build\/(?:ResizableBox|propTypes)\.js$/,
  },
  {
    what: "commonmark's renderers",
    re: /\/node_modules\/commonmark\/lib\/render\/(?:html|xml)\.js$/,
  },
];

type Graph = Readonly<Record<string, readonly string[]>>;

export function unusedPackageCode(rendered: Graph, file = 'rendered.json'): RoomFinding[] {
  const out: RoomFinding[] = [];
  for (const chunk of Object.keys(rendered).sort()) {
    for (const module of rendered[chunk] ?? []) {
      const hit = UNUSED_PACKAGE_CODE.find((u) => u.re.test(module));
      if (hit === undefined) continue;
      out.push({
        rule: 'unused-package-code',
        file,
        subject: module,
        message: `chunk ${chunk} holds ${module} (${hit.what}), which the app never uses: update config/slimPackages.ts (#777)`,
      });
    }
  }
  return out;
}

/** A production build (no `src/dev/` key in its manifest) renders no `src/dev/` module. */
export function devInProduction(
  manifest: Manifest,
  rendered: Graph,
  file = 'rendered.json',
): RoomFinding[] {
  if (Object.keys(manifest).some((k) => k.startsWith('src/dev/'))) return [];
  const out: RoomFinding[] = [];
  for (const chunk of Object.keys(rendered).sort()) {
    for (const module of rendered[chunk] ?? []) {
      if (!module.includes('/src/dev/')) continue;
      out.push({
        rule: 'dev-in-production',
        file,
        subject: module,
        message: `chunk ${chunk} holds ${module}: the galleries and their strings are for the stub build only (#777)`,
      });
    }
  }
  return out;
}

/** Vite's default scoped class name, `_name_hash_line`. */
const LONG_CLASS = /\._[A-Za-z][\w-]*_[a-z0-9]{5}_\d+(?![\w-])/;

/** `files`: the output directory's files; `read` gives a stylesheet's text. */
export function styleFindings(
  files: readonly string[],
  read: (file: string) => string,
): RoomFinding[] {
  const out: RoomFinding[] = [];
  for (const file of [...files].sort()) {
    if (!file.endsWith('.css')) continue;
    const long = LONG_CLASS.exec(read(file))?.[0];
    if (long === undefined) continue;
    out.push({
      rule: 'long-class-name',
      file,
      subject: long,
      message: `${file} has the class ${long}: a build uses short names (config/classNames.ts, #777)`,
    });
  }
  return out;
}

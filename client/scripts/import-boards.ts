/**
 * `npm run import-boards`: imports dashboards of the source format from files (#888, SRF-025, ADR-0091). Without
 * `--import` it writes nothing to a server. Use: docs/user/import.md. The command itself is
 * `src/import/command.ts`, the same modules that the browser runs; here are its files and its terminal.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { registerClientHooks } from './engine-fixtures.ts';

/** `World` of `src/import/command.ts`, which this project's rules don't let a script import by name. */
export interface NodeWorld {
  readonly fetch: typeof fetch;
  readonly cookie: string;
  readonly token: string;
  readonly print: (line: string) => void;
  readonly now: () => number;
  readonly id: () => string;
  readonly files: (paths: readonly string[]) => { readonly path: string; readonly size: number }[];
  readonly read: (path: string) => string;
  readonly write: (dir: string | null, name: string, text: string) => string;
  readonly tracked: (name: string) => boolean;
}

/** What the command itself writes: no source. */
const OUTPUT = /(\.(board|report)|^import-[0-9a-f]{8})\.json$/;

/** Node's files under `cwd`, and its network. */
export function nodeWorld(
  cwd: string,
  cookie: string,
  print: (line: string) => void,
  token = '',
): NodeWorld {
  return {
    fetch,
    cookie,
    token,
    print,
    now: Date.now,
    id: () => randomUUID().slice(0, 8),
    files: (paths) => {
      const out: { path: string; size: number }[] = [];
      const add = (path: string, given: boolean): void => {
        const s = statSync(path);
        if (s.isDirectory()) {
          for (const n of readdirSync(path).sort())
            if (!n.startsWith('.') && !OUTPUT.test(n)) add(join(path, n), false);
        } else if (s.isFile() && (given || path.endsWith('.json')))
          out.push({ path, size: s.size });
      };
      for (const p of paths) add(resolve(cwd, p), true);
      return out;
    },
    read: (path) => readFileSync(resolve(cwd, path), 'utf8'),
    write: (dir, name, text) => {
      const at = dir === null ? cwd : resolve(cwd, dir);
      mkdirSync(at, { recursive: true });
      const path = join(at, name);
      // A run file has private titles: nobody else reads it, and it is never half written.
      const f = openSync(`${path}.new`, 'w', 0o600);
      try {
        writeFileSync(f, text);
        fsyncSync(f);
      } finally {
        closeSync(f);
      }
      renameSync(`${path}.new`, path);
      return path;
    },
    tracked: (name) => {
      const r = spawnSync('git', ['check-ignore', '-q', join(cwd, name)], { cwd, stdio: 'ignore' });
      // 0: ignored; 1: not ignored; anything else: no checkout, or no git.
      return r.status === 1;
    },
  };
}

export async function run(argv: readonly string[], w: NodeWorld): Promise<number> {
  registerClientHooks();
  const path = new URL('../src/import/command.ts', import.meta.url).href;
  const m = (await import(path)) as {
    main: (argv: readonly string[], w: NodeWorld) => Promise<number>;
  };
  return m.main(argv, w);
}

if (import.meta.main) {
  // npm runs a script in the package's directory: the paths are the caller's.
  const cwd = process.env['INIT_CWD'] ?? process.cwd();
  process.exitCode = await run(
    process.argv.slice(2),
    nodeWorld(
      cwd,
      process.env['PULSUS_DASH_COOKIE'] ?? '',
      (s) => {
        console.log(s);
      },
      process.env['PULSUS_DASH_TOKEN'] ?? '',
    ),
  );
}

/**
 * `unit:prom-reader-chunk`: presses work when the editor can't load, so the reader needs the grammar and nothing of the
 * editor, and the build keeps it out of the editor's chunk.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = 'src/editor/lang/promql';

/** Every module that `file` loads, packages by name. Types are gone from a build. */
function loads(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen;
  seen.add(file);
  const source = readFileSync(file, 'utf8').replace(/^(?:import|export) type [^;]*;/gm, '');
  for (const [, from = ''] of source.matchAll(/^(?:import|export)\s[^;]*?from '([^']+)';/gm)) {
    if (!from.startsWith('.')) seen.add(from);
    else {
      const path = join(dirname(file), from);
      loads(existsSync(`${path}.ts`) ? `${path}.ts` : `${path}.tsx`, seen);
    }
  }
  return seen;
}

describe('unit:prom-reader-chunk', () => {
  const all = [...loads(join(DIR, 'edit.ts')), ...loads(join(DIR, 'functions.ts'))];

  it('loads the grammar and nothing of the editor', () => {
    expect([...new Set(all.filter((f) => !f.startsWith('src/')))]).toEqual([
      '@prometheus-io/lezer-promql',
    ]);
  });

  it('stays out of the editor’s chunk', () => {
    const config = readFileSync('vite.config.ts', 'utf8');
    const source = /const EDITOR_MODULE =\s*\/(.+)\/;/.exec(config)?.[1] ?? '';
    const isEditor = new RegExp(source);
    expect(isEditor.test('/client/src/editor/editor.ts')).toBe(true);
    expect(isEditor.test('/client/src/editor/lang/promql/promql.ts')).toBe(true);
    for (const f of all.filter((x) => x.startsWith('src/')))
      expect(isEditor.test(`/client/${f}`), f).toBe(false);
  });
});

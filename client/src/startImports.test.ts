/**
 * unit:start-imports (PRF-033): what each page loads at its start has none of the rules of boards, nor the matcher of patterns that
 * comes with them, nor the words and the colours that only pages show (`config/chunks.ts`: all that the start imports is one chunk). Only static imports count, and the stub API is in
 * no build of a release.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { expect, it } from 'vitest';

const SRC = resolve(import.meta.dirname);
const IMPORT = /^(?:import|export) (?!type\b)(?:[^'";]*?from )?'(\.[^']+)';/gm;

/** All modules that `entries` import, each with who did. */
function importedBy(entries: readonly string[]): ReadonlyMap<string, string> {
  const from = new Map(entries.map((e) => [e, '']));
  for (const file of from.keys()) {
    for (const [, path = ''] of readFileSync(join(SRC, file), 'utf8').matchAll(IMPORT)) {
      const at = resolve(SRC, dirname(file), path);
      const found = [`${at}.ts`, `${at}.tsx`, join(at, 'index.ts')].find((x) => existsSync(x));
      const name = found === undefined ? null : relative(SRC, found);
      if (name !== null && name !== 'api/StubApi.ts' && !from.has(name)) from.set(name, file);
    }
  }
  return from;
}

it('the query languages, which load beside a page, need no words of the pages: Retry of the page would not load them again', () => {
  const all = importedBy(
    ['promql', 'logql', 'traceql'].map((lang) => `editor/lang/${lang}/${lang}.ts`),
  );
  expect(all.get('i18n/messages.en-GB.ts')).toBeUndefined();
  expect(all.get('i18n/t.ts')).toBeUndefined();
});

it('the start and the list of boards import no rules of boards, no words and no colours of the pages', () => {
  const all = importedBy(['main.tsx', 'pages/boards/BoardsPage.tsx']);
  expect(all.size).toBeGreaterThan(100);
  const not = [
    'boards/spec.ts',
    'boards/options.ts',
    'boards/editorState.ts',
    'security/matcher.ts',
    'i18n/messages.en-GB.ts',
    'styles/tokens.ts',
  ];
  expect(not.filter((x) => all.has(x)).map((x) => `${x} by ${all.get(x) ?? ''}`)).toEqual([]);
});

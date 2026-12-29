import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { TEXT_IMPORT_FIXTURE, textImportFixture } from './text-import-fixtures.ts';

// unit:import-text-places (TS; #888, SRF-017): the committed text boxes equal a fresh run; the Go suite checks that each
// that stayed a variable finds what the source's expression finds.
it('wire/fixtures/plan/text-import.json equals a fresh run', { timeout: 30_000 }, async () => {
  let committed = '';
  try {
    committed = readFileSync(TEXT_IMPORT_FIXTURE, 'utf8');
  } catch {
    committed = '';
  }
  expect(committed, 'stale: run npm run text-import-fixtures -- --write').toBe(
    await textImportFixture(),
  );
});

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FIELD_FIXTURE, fieldConfigFixture } from './field-config-fixtures.ts';

// unit:field-format-parity (#421; VIZ-057): the committed corpus equals a fresh run.
describe('unit:field-format-parity fixture', () => {
  it('api/fixtures/field-config/format.json equals a fresh run', async () => {
    let committed = '';
    try {
      committed = readFileSync(FIELD_FIXTURE, 'utf8');
    } catch {
      committed = '';
    }
    expect(committed, 'stale: run npm run field-config-fixtures -- --write').toBe(
      await fieldConfigFixture(),
    );
  });
});

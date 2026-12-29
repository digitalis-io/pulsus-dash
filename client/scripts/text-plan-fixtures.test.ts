import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TEXT_FIXTURE, textPlanFixture } from './text-plan-fixtures.ts';

// unit:text-variable-plan (TS; #888, T07-031): the committed texts and queries equal a fresh run; the Go suite checks
// that the server's planner, routes and alert rules make the same, and that no text leaves its place.
describe('unit:text-variable-plan fixture', () => {
  it('wire/fixtures/plan/text.json equals a fresh run', async () => {
    let committed = '';
    try {
      committed = readFileSync(TEXT_FIXTURE, 'utf8');
    } catch {
      committed = '';
    }
    expect(committed, 'stale: run npm run text-plan-fixtures -- --write').toBe(
      await textPlanFixture(),
    );
  });
});

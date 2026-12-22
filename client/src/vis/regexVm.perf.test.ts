/**
 * The time budgets of the browser's regex matcher (#421; T28-002, T28 §7), in the `perf` project
 * (#774): the classic backtracking trap, and the largest valid program over the longest subject.
 */
import { describe, expect, it } from 'vitest';
import { steadyMs } from '../test/steady';
import { compileRegex, fullMatch } from './regexVm';

const ALTS = Array.from({ length: 97 }, (_, i) =>
  i === 2 ? 'c' : String.fromCodePoint(0x100 + i),
);

describe('unit:field-config regex VM (T28 §7, budget)', () => {
  it.each([
    ['the classic backtracking trap', `${'a{1,16}'.repeat(12)}b`, 'a'.repeat(50), 5],
    [
      'the largest program over the longest subject',
      `(${ALTS.join('|')}){16}`,
      'c'.repeat(256),
      20,
    ],
  ])('%s', async (_, pattern, subject, budgetMs) => {
    const prog = compileRegex(pattern);
    if (prog === null) throw new Error('the pattern does not compile');
    const ms = await steadyMs(() => fullMatch(prog, subject), { budgetMs, batch: 5, samples: 5 });
    expect(ms).toBeLessThan(budgetMs);
  });
});

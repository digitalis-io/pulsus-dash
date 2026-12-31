// unit:prom-several what is drawn of each query, and whether a limit is about it (SRF-030, T09 §4.9).
import { describe, expect, it } from 'vitest';
import type { Unit } from '../../i18n/format';
import { ser } from '../../test/exploreTestKit';
import { EMPTY_COMPLETENESS } from '../../test/histogramFixtures';
import type { RunOutcome } from '../useExploreRun';
import { drawnNow, type QueryNow } from './nowDrawn';
import { mergeAnswers, scalesOf } from './several';

const NONE: Unit = { kind: 'none' };
const UNITS = { value: NONE, count: NONE };
type State = 'drawn' | 'refreshed' | 'old' | 'none' | 'failed';
/** Queries A, B … in these states: `old` shows the lines of another text while its own are read. */
function limits(...states: State[]) {
  const queries = states.map((s, at): QueryNow => {
    const isShown = s !== 'none' && s !== 'failed';
    const shown: RunOutcome = {
      text: `m${String(at)}`,
      planned: { rateApplied: false } as never,
      result: {
        kind: 'series',
        source: 'range',
        series: [ser(at + 1, {}, [1, 2])],
        stepMs: 5000,
        completeness: EMPTY_COMPLETENESS,
      },
      durationMs: 1,
    };
    return {
      at,
      letter: 'ABCDEF'.charAt(at),
      text: `m${String(at)}`,
      rate: true,
      state: s === 'drawn' ? 'answered' : s === 'failed' ? 'failed' : 'reading',
      shown: isShown ? shown : null,
      isOwn: s === 'drawn' || s === 'refreshed',
      units: isShown ? UNITS : null,
    };
  });
  const merged = mergeAnswers(
    queries.flatMap(({ at, letter, text, shown }) =>
      shown === null ? [] : [{ at, letter, text, result: shown.result, units: UNITS }],
    ),
  );
  const several = merged === null ? null : { merged, scales: scalesOf(merged.measures) };
  return drawnNow(queries, 'line', UNITS, several)
    .queries.filter((q) => q.takesLimit)
    .map((q) => q.letter)
    .join('');
}

describe('unit:prom-several which query a limit is about', () => {
  it.each<[string, State[], string]>([
    ['all are read', ['drawn', 'drawn', 'drawn'], 'ABC'],
    ['one after the first is still read', ['drawn', 'none', 'drawn'], 'AC'],
    ['one after it shows what it had before', ['drawn', 'old', 'drawn'], 'AC'],
    ['the first is read again', ['refreshed', 'none', 'drawn'], 'AC'],
    ['the first is still read', ['none', 'drawn', 'drawn'], ''],
    ['the first shows what it had before', ['old', 'drawn'], ''],
    ['the first has failed, the next is read', ['failed', 'none', 'drawn'], ''],
    ['the first has failed, the next stands on the left', ['failed', 'drawn', 'none'], 'B'],
  ])('%s', (_, states, want) => {
    expect(limits(...states)).toBe(want);
  });
});

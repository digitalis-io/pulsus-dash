/**
 * unit:mapping-notes (#423; VIZ-141, T28-005): what the editor says about a list of mappings before anybody is
 * misled by it: a row that nothing reaches, a value that thresholds call bad and the row healthy, the numbers
 * between two that a mean can have, and a hole between two ranges.
 */
import { describe, expect, it } from 'vitest';
import type { FieldMapping } from '../api/types';
import {
  healthyOver,
  mapsElsewhere,
  meanGap,
  rangeGap,
  readsOf,
  showsMean,
  takenBy,
} from './mappingNotes';
import { parseMatch } from './mappingText';

const on = (when: string, more: Partial<FieldMapping> = { text: 'x' }): FieldMapping => {
  const match = parseMatch(when, 'both');
  if (match === null) throw new Error(when);
  return { match, ...more };
};
const list = (...whens: string[]): FieldMapping[] => whens.map((w) => on(w));
const OK = { colour: { role: 'state', state: 'ok' } } as const;

describe('unit:mapping-notes', () => {
  it.each<[string[], number]>([
    [['0', '0'], 0],
    [['0 to 5', '3'], 0],
    [['0 to 5', '1 to 4'], 0],
    [['0 to 5', '0 to 5'], 0],
    [['0 to <5', '0 to 5'], -1],
    [['0 to <5', '5'], -1],
    [['>= 0', '3 to 9'], 0],
    [['>= 0', '>= 3'], 0],
    [['>= 3', '>= 0'], -1],
    [['1', '> 0'], -1],
    [['/err.*/', 'error'], 0],
    [['/err.*/', '/err.*/'], 0],
    [['/err.*/', 'warn'], -1],
    [['200', '"200"'], 0],
    [['5', '1', '0 to 2', '1'], 1],
    [['/.*/', '""'], -1],
  ])('%j: the last is taken by row %i', (whens, by) => {
    expect(takenBy(list(...whens), whens.length - 1, false)).toBe(by);
  });

  it('for all columns of a table a number takes no text', () => {
    expect(takenBy(list('200', '"200"'), 1, true)).toBe(-1);
    expect(takenBy(list('"200"', '"200"'), 1, true)).toBe(0);
  });

  it('healthy where a threshold says otherwise', () => {
    const above = {
      direction: 'above' as const,
      steps: [
        { value: 80, state: 'failing' as const, label: '' },
        { value: 50, state: 'watch' as const, label: '' },
      ],
    };
    expect(healthyOver([on('90', OK)], 0, above)).toEqual({ value: 90, state: 'failing' });
    expect(healthyOver([on('10', OK)], 0, above)).toBeNull();
    expect(healthyOver([on('90')], 0, above)).toBeNull();
    expect(healthyOver([on('0 to 60', OK)], 0, above)).toEqual({ value: 50, state: 'watch' });
    expect(healthyOver([on('0 to <50', OK)], 0, above)).toBeNull();
    expect(healthyOver([on('> 80', OK)], 0, above)?.state).toBe('failing');
    // The worst of what the range takes.
    expect(healthyOver([on('>= 0', OK)], 0, above)).toEqual({ value: 80, state: 'failing' });
    const below = {
      direction: 'below' as const,
      steps: [{ value: 0, state: 'failing' as const, label: '' }],
    };
    expect(healthyOver([on('0', OK)], 0, below)).toEqual({ value: 0, state: 'failing' });
    expect(healthyOver([on('< 5', OK)], 0, below)?.state).toBe('failing');
    expect(healthyOver([on('up', OK)], 0, below)).toBeNull();
    expect(healthyOver([on('0', OK)], 0, null)).toBeNull();
  });

  it('only of what no row before it takes', () => {
    const t = {
      direction: 'above' as const,
      steps: [{ value: 80, state: 'failing' as const, label: '' }],
    };
    const bad = { colour: { role: 'state', state: 'failing' } } as const;
    expect(healthyOver([on('>= 80', bad), on('>= 0', OK)], 1, t)).toBeNull();
    expect(healthyOver([on('80 to 90', bad), on('>= 0', OK)], 1, t)).toEqual({
      value: 91,
      state: 'failing',
    });
    // Between two that are taken.
    const list = [on('80 to 90', bad), on('>= 95', bad), on('>= 0', OK)];
    expect(healthyOver(list, 2, t)).toEqual({ value: 91, state: 'failing' });
    // Near where the row ends, not at the far end of the numbers.
    const below = { ...t, direction: 'below' as const };
    expect(healthyOver([on('-1e15 to <5', OK)], 0, below)).toEqual({ value: 4, state: 'failing' });
  });

  it('a mean between two values', () => {
    expect(meanGap(list('1', '0'))).toEqual([0, 1]);
    expect(meanGap(list('0', '1', '3'))).toEqual([0, 1]);
    expect(meanGap(list('1', '0', '>0 to <1'))).toBeNull();
    expect(meanGap(list('0'))).toBeNull();
    expect(meanGap(list('0', '0'))).toBeNull();
  });

  it('a hole between two ranges', () => {
    expect(rangeGap(list('6 to 10', '1 to 5'))).toEqual([5, 6]);
    expect(rangeGap(list('1 to <5', '5 to 9'))).toBeNull();
    expect(rangeGap(list('< 20', '>= 90'))).toEqual([20, 90]);
    expect(rangeGap(list('0 to 10', '2 to 3', '8 to 20'))).toBeNull();
    expect(rangeGap(list('0 to 1', '5'))).toBeNull();
    // A value between them is taken; the open point is not.
    expect(rangeGap(list('1 to 5', '6', '7 to 9'))).toEqual([5, 6]);
    expect(rangeGap(list('1 to <5', '5', '>5 to 9'))).toBeNull();
    expect(rangeGap(list('< 5', '> 5'))).toEqual([5, 5]);
    expect(rangeGap(list('< 5', '>= 5'))).toBeNull();
    expect(rangeGap(list('0', '1', '>= 5'))).toBeNull();
  });

  it('how a number reads: with the overrides of its own field, whichever sets it', () => {
    const vis = {
      kind: 'table' as const,
      unit: { id: 'percent' as const },
      fields: {
        overrides: [
          {
            match: { by: 'regex' as const, pattern: 'La.*' },
            set: { unit: { id: 'bytes' as const } },
          },
          { match: { by: 'name' as const, name: 'Last' }, set: { decimals: 1, noValue: 'x' } },
          {
            match: { by: 'name' as const, name: 'When' },
            set: { unit: { id: 'dateTime' as const } },
          },
        ],
      },
    };
    const field = (key: string) => ({
      key,
      shownName: key,
      labelText: key,
      labels: {},
      type: 'number' as const,
      source: { ref: null, rateApplied: false },
    });
    expect(readsOf(vis, field('Last'))).toMatchObject({ unit: { kind: 'bytes' }, decimals: 1 });
    expect(readsOf(vis, field('Mean'))).toMatchObject({ unit: { kind: 'percent' } });
    expect(readsOf(vis, field('When'))).toBeNull();
  });

  it('mappings from elsewhere, also for fields that no result has', () => {
    const own = { mappings: list('0') };
    const vis = { kind: 'stat' as const, fields: { defaults: own } };
    expect(mapsElsewhere(vis, [], [])).toBe(true);
    expect(mapsElsewhere({ kind: 'stat' }, [], [])).toBe(false);
    expect(
      mapsElsewhere({ kind: 'stat' }, [{ match: { by: 'name', name: 'a' }, set: own }], []),
    ).toBe(true);
  });

  it('whether the panel shows a mean', () => {
    expect(showsMean({ kind: 'stat' })).toBe(false);
    expect(showsMean({ kind: 'stat', options: { reducer: 'mean' } })).toBe(true);
    expect(showsMean({ kind: 'stat', options: { reducer: 'max' } })).toBe(false);
    // One moment has one value: the mean of it is itself.
    expect(showsMean({ kind: 'stat', options: { reducer: 'mean', queryType: 'instant' } })).toBe(
      false,
    );
    expect(showsMean({ kind: 'table', options: { reducers: ['mean'] } })).toBe(true);
    expect(showsMean({ kind: 'table', options: { reducers: ['last', 'mean'] } })).toBe(false);
    expect(showsMean({ kind: 'table', options: { reducers: ['last', 'mean'] } }, 'Mean #A')).toBe(
      true,
    );
    expect(showsMean({ kind: 'table', options: { reducers: ['last', 'mean'] } }, 'Last #A')).toBe(
      false,
    );
    expect(showsMean({ kind: 'line' })).toBe(false);
  });
});

/** The link state's texts (#674 §3.3, T16 Table 4.17a; ALR-097). */
import { describe, expect, it } from 'vitest';
import { linkStateTexts } from './text';

describe('linkStateTexts (#674 §3.3)', () => {
  it('each state', () => {
    expect(linkStateTexts({ state: 'inSync' })).toEqual(['In sync']);
    expect(linkStateTexts({ state: 'unverified' })).toEqual(['Not checked']);
    expect(linkStateTexts({ state: 'drifted', drift: 'panel' })).toEqual([
      '≠ Panel query changed since this alert was created',
    ]);
    expect(linkStateTexts({ state: 'drifted', drift: 'rule' })).toEqual([
      '≠ This chart shows a different query',
    ]);
    expect(linkStateTexts({ state: 'drifted', drift: 'both' })).toEqual([
      '≠ Panel query changed since this alert was created',
      '≠ This chart shows a different query',
    ]);
    expect(linkStateTexts({ state: 'unlinked', reason: 'boardDeleted' })).toEqual([
      'Unlinked · board deleted',
    ]);
    expect(linkStateTexts({ state: 'unlinked', reason: 'refRemoved' })).toEqual([
      'Unlinked · query removed',
    ]);
    expect(linkStateTexts({ state: 'unlinked', reason: 'panelRemoved' })).toEqual([
      'Unlinked · panel removed',
    ]);
  });
});

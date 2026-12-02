/** A save's field error texts (#290 §4.4): an older server's refusal of panel units. */
import { describe, expect, it } from 'vitest';
import type { BoardSpec } from '../api/types';
import { fieldMessage, saveFieldMessage, unitsUnsupported } from './fieldMessages';

const SPEC: BoardSpec = {
  title: 'B',
  panels: [
    {
      id: 'p-1',
      title: 'A',
      grid: { x: 0, y: 0, w: 6, h: 8 },
      query: { lang: 'promql', text: 'up' },
      vis: { kind: 'line', unit: { id: 'seconds' } },
    },
  ],
  sections: [],
};

describe('unitsUnsupported', () => {
  it('board.json.unknownKey at …/vis/unit is the units text', () => {
    const f = { pointer: '/panels/0/vis/unit', messageKey: 'board.json.unknownKey' };
    expect(unitsUnsupported(f)).toBe(true);
    expect(saveFieldMessage(SPEC, f)).toBe('This server does not support panel units yet');
    const other = { pointer: '/panels/0/vis/legend', messageKey: 'board.json.unknownKey' };
    expect(unitsUnsupported(other)).toBe(false);
    expect(saveFieldMessage(SPEC, other)).toBe(fieldMessage('board.json.unknownKey'));
    const suffix = {
      pointer: '/panels/0/vis/unit/suffix',
      messageKey: 'board.unit.suffix.invalid',
    };
    expect(unitsUnsupported(suffix)).toBe(false);
    expect(saveFieldMessage(SPEC, suffix)).toBe('Suffix: 1 to 16 characters, no spaces');
  });
});

// unit:board-spec-grouped (#434, T22 §4.9.2): an older server refuses a bar chart's groupBy and
// groupMode with board.json.unknownKey.
describe('groupedBarsUnsupported', () => {
  const bars = (kind: 'barchart' | 'histogram'): BoardSpec => ({
    title: 'B',
    panels: [
      {
        id: 'p-1',
        title: 'A',
        grid: { x: 0, y: 0, w: 6, h: 8 },
        query: { lang: 'promql', text: 'up' },
        vis: { kind, options: { groupBy: 'region', groupMode: 'stacked' } },
      },
    ],
    sections: [],
  });
  it('unknownKey at a bar chart groupBy or groupMode is the grouped-bars text', () => {
    for (const key of ['groupBy', 'groupMode']) {
      const f = { pointer: `/panels/0/vis/options/${key}`, messageKey: 'board.json.unknownKey' };
      expect(saveFieldMessage(bars('barchart'), f)).toBe(
        'This server does not support grouped bars yet',
      );
      // A histogram has both keys on any server: its own refusal stands.
      expect(saveFieldMessage(bars('histogram'), f)).toBe(fieldMessage('board.json.unknownKey'));
    }
  });
});

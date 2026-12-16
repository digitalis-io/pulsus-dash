/** A save's field error texts (#290 §4.4): an older server's refusal of panel units. */
import { describe, expect, it } from 'vitest';
import type { BoardSpec } from '../api/types';
import {
  fieldMessage,
  logDisplayUnsupported,
  saveFieldMessage,
  styleUnsupported,
  unitsUnsupported,
} from './fieldMessages';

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

// unit:board-spec-fields (#421, T28 §6): an older server refuses `vis.fields` with
// board.json.unknownKey, shown as "This server does not support field overrides yet".
describe('fieldsUnsupported', () => {
  const spec = (section: boolean): BoardSpec => {
    const p: BoardSpec['panels'][number] = {
      id: 'p-1',
      title: 'A',
      grid: { x: 0, y: 0, w: 6, h: 8 },
      query: { lang: 'promql', text: 'up' },
      vis: { kind: 'line', fields: { defaults: { decimals: 1 } } },
    };
    return section
      ? {
          title: 'B',
          panels: [],
          sections: [{ id: 's-1', title: 'S', collapsed: false, panels: [p] }],
        }
      : { title: 'B', panels: [p], sections: [] };
  };
  it('unknownKey at …/vis/fields is the field-config text', () => {
    for (const [section, pointer] of [
      [false, '/panels/0/vis/fields'],
      [true, '/sections/0/panels/0/vis/fields'],
    ] as const) {
      expect(
        saveFieldMessage(spec(section), { pointer, messageKey: 'board.json.unknownKey' }),
      ).toBe('This server does not support field overrides yet');
    }
    // A later part's key under fields is its own refusal.
    const f = {
      pointer: '/panels/0/vis/fields/overrides/0/set/colour',
      messageKey: 'board.json.unknownKey',
    };
    expect(saveFieldMessage(spec(false), f)).toBe(fieldMessage('board.json.unknownKey'));
  });
});

// unit:tooltip-options (#583, T27-016): an older server (before v32) refuses a line's tooltip.
describe('styleUnsupported knows tooltip', () => {
  it('board.json.unknownKey at …/options/tooltip and its members is the style text', () => {
    for (const pointer of [
      '/panels/0/vis/options/tooltip',
      '/panels/0/vis/options/tooltip/mode',
      '/sections/1/panels/2/vis/options/tooltip/sort',
    ]) {
      expect(styleUnsupported({ pointer, messageKey: 'board.json.unknownKey' }), pointer).toBe(
        true,
      );
    }
    expect(
      styleUnsupported({
        pointer: '/panels/0/vis/options/tooltip/pin',
        messageKey: 'board.json.unknownKey',
      }),
    ).toBe(false);
    expect(
      styleUnsupported({
        pointer: '/panels/0/vis/options/tooltip',
        messageKey: 'board.options.tooltip.invalid',
      }),
    ).toBe(false);
  });
});

// unit:board-spec-log-patterns (#376, T26 §5.3): a server before the log-patterns version refuses a
// Logs panel's mode and patternBaseline as an unknown key; on a line panel the client's own check
// keeps its text.
describe('logDisplayUnsupported knows mode and patternBaseline', () => {
  const logs = (kind: 'logs' | 'line'): BoardSpec => ({
    title: 'B',
    panels: [
      {
        id: 'p-1',
        title: 'A',
        grid: { x: 0, y: 0, w: 6, h: 8 },
        query:
          kind === 'logs' ? { lang: 'logql', text: '{app="a"}' } : { lang: 'promql', text: 'up' },
        vis: { kind, options: { patternBaseline: 'prev' } },
      },
    ],
    sections: [],
  });
  it('unknownKey at …/options/patternBaseline: logs true, line false', () => {
    const f = {
      pointer: '/panels/0/vis/options/patternBaseline',
      messageKey: 'board.json.unknownKey',
    };
    expect(logDisplayUnsupported(logs('logs'), f)).toBe(true);
    expect(logDisplayUnsupported(logs('line'), f)).toBe(false);
    const mode = { pointer: '/panels/0/vis/options/mode', messageKey: 'board.json.unknownKey' };
    expect(logDisplayUnsupported(logs('logs'), mode)).toBe(true);
    expect(saveFieldMessage(logs('logs'), f)).toBe(
      'This server does not support saved log display options yet',
    );
  });
});

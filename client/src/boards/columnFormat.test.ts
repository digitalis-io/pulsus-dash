/**
 * unit:column-format (#888 A3b; T28 §4.2, VIZ-140): a column's name, unit, decimals and no-value text set
 * from its own header are one override by its id, which wins over what the others say, and goes when
 * nothing of it is left. What another kind holds stays with its override.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec, FieldOverride } from '../api/types';
import type { FieldInfo } from '../vis/fields';
import { formatColumn, othersOf, ownFormat } from './columnFormat';
import { mapsElsewhere } from './mappingNotes';
import { MAX_FIELD_OVERRIDES } from './fields';
import { changeKind, joinFields } from './heldFields';
import { checkBoardSpec } from './spec';

type Vis = DataPanelSpec['vis'];
const col = (id: string): FieldInfo => ({
  key: id,
  shownName: id,
  labelText: id,
  labels: {},
  type: 'number',
  source: { ref: 'A', rateApplied: false },
});
const B = col('Value #B');
const own = (set: FieldOverride['set'], name = 'Value #B'): FieldOverride => ({
  match: { by: 'name', name },
  set,
});
const table = (...overrides: FieldOverride[]): Vis => ({
  kind: 'table',
  ...(overrides.length === 0 ? {} : { fields: { overrides } }),
});
const REGEX: FieldOverride = {
  match: { by: 'regex', pattern: '^Value.*' },
  set: { unit: { id: 'bytes' } },
};

const mappedElsewhere = (vis: Vis, c: FieldInfo): boolean =>
  mapsElsewhere(vis, othersOf(vis.fields, c), [c]);

describe('unit:column-format', () => {
  it('a name, then a unit: one override', () => {
    const named = formatColumn(table(), null, B, { displayName: 'Memory' });
    expect(named?.vis).toEqual(table(own({ displayName: 'Memory' })));
    const both = formatColumn(named?.vis ?? table(), null, B, { unit: { id: 'dateTime' } });
    expect(both?.vis).toEqual(table(own({ displayName: 'Memory', unit: { id: 'dateTime' } })));
    expect(ownFormat(both?.vis.fields, B)).toEqual({
      displayName: 'Memory',
      unit: { id: 'dateTime' },
    });
    const spec = {
      title: 'B',
      panels: [
        {
          id: 'p',
          title: 'A',
          grid: { x: 0, y: 0, w: 6, h: 6 },
          query: { lang: 'promql' as const, text: 'up' },
          vis: both?.vis ?? table(),
        },
      ],
      sections: [],
    };
    expect(checkBoardSpec(spec)).toEqual([]);
  });

  it('nothing left: no override and no key', () => {
    const vis = table(own({ displayName: 'Memory' }));
    expect(formatColumn(vis, null, B, { displayName: null })?.vis).toEqual(table());
    expect(formatColumn(table(REGEX), null, B, { unit: null })?.vis).toEqual(table(REGEX));
  });

  it('its mappings go after a pattern that sets some, whole; an empty list is one too (#423)', () => {
    const on = (value: number, text: string) => ({
      match: { kind: 'value' as const, value },
      text,
    });
    const all: FieldOverride = {
      match: { by: 'regex', pattern: '^Value.*' },
      set: { mappings: [on(0, 'NO')] },
    };
    const vis = table(own({ displayName: 'Memory' }), all);
    expect(mappedElsewhere(vis, B)).toBe(true);
    const next = formatColumn(vis, null, B, { mappings: [on(1, 'YES')] })?.vis ?? table();
    expect(next.fields?.overrides).toEqual([
      own({ displayName: 'Memory' }),
      all,
      own({ mappings: [on(1, 'YES')] }),
    ]);
    expect(ownFormat(next.fields, B)).toEqual({
      displayName: 'Memory',
      mappings: [on(1, 'YES')],
    });
    const none = formatColumn(next, null, B, { mappings: [] })?.vis ?? table();
    expect(ownFormat(none.fields, B).mappings).toEqual([]);
    expect(formatColumn(none, null, B, { mappings: null })?.vis).toEqual(vis);
  });

  it('which mappings a column has from elsewhere: a label none of those about numbers (#423)', () => {
    const vis: Vis = {
      kind: 'table',
      fields: { defaults: { mappings: [{ match: { kind: 'value', value: 0 }, text: 'DOWN' }] } },
    };
    expect(mappedElsewhere(vis, B)).toBe(true);
    expect(mappedElsewhere(vis, { ...col('code'), type: 'string' })).toBe(false);
    const its = own({ mappings: [{ match: { kind: 'value', value: 1 }, text: 'x' }] });
    expect(mappedElsewhere(table(its), B)).toBe(false);
  });

  it('wins over a pattern after it', () => {
    const vis = table(own({ displayName: 'Memory', unit: { id: 'bits' } }), REGEX);
    const next = formatColumn(vis, null, B, { unit: { id: 'percent' } });
    expect(next?.vis.fields?.overrides).toEqual([
      own({ displayName: 'Memory' }),
      REGEX,
      own({ unit: { id: 'percent' } }),
    ]);
    // A property that nothing after it sets stays where the column's override is.
    expect(formatColumn(vis, null, B, { decimals: 1 })?.vis.fields?.overrides?.[0]?.set).toEqual({
      displayName: 'Memory',
      unit: { id: 'bits' },
      decimals: 1,
    });
  });

  it('refused when there is no room, or the id is too long to be named', () => {
    const many = Array.from({ length: MAX_FIELD_OVERRIDES }, (_, i) =>
      own({ decimals: 1 }, `c${String(i)}`),
    );
    expect(formatColumn(table(...many), null, B, { displayName: 'x' })).toBeNull();
    expect(formatColumn(table(...many), null, col('c3'), { displayName: 'x' })).not.toBeNull();
    expect(formatColumn(table(), null, col('x'.repeat(257)), { displayName: 'x' })).toBeNull();
  });

  it('what a line had and a table does not take stays with its override', () => {
    const line: Vis = {
      kind: 'line',
      fields: {
        overrides: [
          own({ decimals: 1, style: { lineWidth: 3 } }),
          own({ decimals: 2, axisPlacement: 'right' }, 'c'),
        ],
      },
    };
    const to = changeKind(line, null, 'table');
    const next = formatColumn(to.vis, to.held, B, { decimals: null });
    expect(next?.vis.fields?.overrides).toEqual([own({ decimals: 2 }, 'c')]);
    expect(joinFields(next?.vis.fields, next?.held ?? null)?.overrides).toEqual([
      own({ style: { lineWidth: 3 } }),
      own({ decimals: 2, axisPlacement: 'right' }, 'c'),
    ]);
  });
});

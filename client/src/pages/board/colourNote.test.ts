// VIZ-144, T28-004, T28-005: where a colour of its own doesn't show, in words.
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import { colourNote } from './colourNote';

type Vis = DataPanelSpec['vis'];
const thresholds: NonNullable<Vis['thresholds']> = {
  direction: 'above',
  steps: [{ value: 1, state: 'failing', label: '' }],
};
const mapped = (
  colour: { role: 'state'; state: 'failing' } | { role: 'series'; index: number },
) => ({
  defaults: { mappings: [{ match: { kind: 'value' as const, value: 0 }, colour }] },
});

describe('colourNote', () => {
  it('thresholds colour every value; a mapped state only its own', () => {
    expect(colourNote({ kind: 'bargauge' })).toBeNull();
    expect(colourNote({ kind: 'bargauge', thresholds })).toBe(
      'Thresholds colour this panel: this colour doesn’t show.',
    );
    const fields = mapped({ role: 'state', state: 'failing' });
    const some = 'A value with a mapped state shows that state’s colour.';
    expect(colourNote({ kind: 'bargauge', fields })).toBe(some);
    // Thresholds that aren't about a card's fields.
    expect(colourNote({ kind: 'bargauge', fields, thresholds }, false)).toBe(some);
    const percent = { ...thresholds, mode: 'percent' as const };
    // Percents of limits that nobody knows take the colour away all the same (T22-032).
    expect(colourNote({ kind: 'bargauge', fields, thresholds: percent })).toBe(
      'Thresholds colour this panel: this colour doesn’t show.',
    );
    expect(colourNote({ kind: 'bargauge' }, true)).toBe(
      'Thresholds colour this panel: this colour doesn’t show.',
    );
    expect(colourNote({ kind: 'line', fields })).toBeNull();
    expect(colourNote({ kind: 'stat', fields: mapped({ role: 'series', index: 0 }) })).toBeNull();
  });
});

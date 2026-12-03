/**
 * The Style section's model (plan #411 §3.1; T27 §4.4, §6): presets, non-defaults only, dependent
 * keys, Missing data always explicit, axes, groups, durations and the validator's new errors.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec, VisOptions } from '../api/types';
import {
  addRightAxis,
  applyPreset,
  formatSpan,
  groupModified,
  newStyleErrors,
  nullsChoice,
  parseSpan,
  presetOf,
  PRESETS,
  removeRightAxis,
  resetGroup,
  withAxis,
  withNulls,
  withOptions,
  withTooltip,
  STYLE_GROUPS,
  type PresetId,
} from './styleEditor';

type Vis = DataPanelSpec['vis'];
const line = (options?: VisOptions, axes?: Vis['axes']): Vis => ({
  kind: 'line',
  ...(options === undefined ? {} : { options }),
  ...(axes === undefined ? {} : { axes }),
});

describe('presets (U1, U2)', () => {
  it('U1: each preset writes exactly its keys; line clears the preset keys only', () => {
    for (const id of Object.keys(PRESETS) as PresetId[]) {
      const want = PRESETS[id];
      expect(applyPreset(undefined, id) ?? {}, id).toEqual(want);
    }
    expect(PRESETS.stacked).toEqual({ fillOpacity: 60, stack: 'normal' });
    expect(
      applyPreset(
        { fillOpacity: 60, stack: 'normal', stackGroup: 'B', lineWidth: 2, colourBy: 'value' },
        'line',
      ),
    ).toEqual({ lineWidth: 2, colourBy: 'value' });
  });

  it('U2: presetOf compares the preset keys only', () => {
    expect(presetOf(undefined)).toBe('line');
    expect(presetOf({ fillOpacity: 60, stack: 'normal', lineWidth: 3 })).toBe('stacked');
    expect(presetOf({ fillOpacity: 61, stack: 'normal' })).toBeNull();
  });
});

describe('withOptions (U3)', () => {
  it('drops defaults and dependent keys', () => {
    expect(withOptions({ stack: 'normal', stackGroup: 'B' }, { stack: 'none' })).toBeUndefined();
    expect(
      withOptions({ fillOpacity: 20, gradientMode: 'hue' }, { fillOpacity: undefined }),
    ).toBeUndefined();
    expect(withOptions({ lineStyle: 'dash', dash: [6, 4] }, { lineStyle: 'dot' })).toEqual({
      lineStyle: 'dot',
    });
    expect(withOptions(undefined, { lineWidth: 1.5 })).toBeUndefined();
    expect(withOptions({ fillOpacity: 20 }, { gradientMode: 'none' })).toEqual({
      fillOpacity: 20,
    });
  });
});

describe('Missing data (U3b)', () => {
  it('withNulls always stores the choice', () => {
    expect(withNulls({}, 'gap')).toEqual({ nulls: 'gap' });
    expect(withNulls({}, 'zero')).toEqual({ nulls: 'zero' });
    expect(withNulls({ nulls: 'zero' }, 'gap')).toEqual({ nulls: 'gap' });
    expect(withNulls({ nulls: 'gap' }, 'zero')).toEqual({ nulls: 'zero' });
    expect(withNulls({ nulls: 'connect', connectBelowMs: 9 }, 'connect')).toEqual({
      nulls: 'connect',
    });
    expect(withNulls({ nulls: 'connect', connectBelowMs: 9 }, 'zero')).toEqual({ nulls: 'zero' });
    expect(withNulls({}, 'connectBelow')).toEqual({ nulls: 'connect', connectBelowMs: 300000 });
    expect(withNulls({ nulls: 'connect', connectBelowMs: 9 }, 'connectBelow')).toEqual({
      nulls: 'connect',
      connectBelowMs: 9,
    });
    expect(resetGroup('missing', line({ nulls: 'gap', gapAboveMs: 5 }))).toEqual({ kind: 'line' });
  });

  it('nullsChoice: stored, else the query default', () => {
    expect(nullsChoice({ nulls: 'connect', connectBelowMs: 5 }, 'gap')).toBe('connectBelow');
    expect(nullsChoice({ nulls: 'connect' }, 'gap')).toBe('connect');
    expect(nullsChoice({}, 'zero')).toBe('zero');
    expect(nullsChoice({}, null)).toBeNull();
    expect(nullsChoice({ nulls: 'gap' }, 'zero')).toBe('gap');
  });
});

describe('durations (U4)', () => {
  it('parseSpan and formatSpan', () => {
    expect(parseSpan('5m')).toBe(300000);
    expect(parseSpan('1h30m')).toBe(5400000);
    expect(parseSpan('250ms')).toBe(250);
    for (const bad of ['0s', '5', 'abc', '5 m', '']) expect(parseSpan(bad), bad).toBeNull();
    expect(formatSpan(5400000)).toBe('1h30m');
    expect(formatSpan(90000)).toBe('1m30s');
    expect(formatSpan(1500)).toBe('1s500ms');
  });
});

describe('newStyleErrors (U5)', () => {
  it('reports the errors the edit adds, through checkBoardSpec', () => {
    const prev: Vis = { kind: 'line' };
    expect(
      newStyleErrors(
        prev,
        line(undefined, { left: { scale: { kind: 'log', base: 10 }, min: -1 } }),
      ),
    ).toEqual([{ suffix: '/vis/axes/left/min', messageKey: 'board.axes.min.invalid' }]);
    const lw = newStyleErrors(prev, line({ lineWidth: 0.3 }));
    expect(lw).toHaveLength(1);
    expect(lw[0]?.suffix).toBe('/vis/options/lineWidth');
    expect(newStyleErrors(prev, prev)).toEqual([]);
  });
});

describe('groups (U6)', () => {
  it('groupModified and resetGroup', () => {
    expect(groupModified('fill', line({ fillOpacity: 0 }))).toBe(true);
    expect(groupModified('stack', line({ stack: 'none' }))).toBe(false);
    // T27 §6: the gradient's default is none (plan r4 #9).
    expect(groupModified('fill', line({ gradientMode: 'none' }))).toBe(false);
    expect(
      resetGroup('fill', line({ fillOpacity: 20, gradientMode: 'hue', lineWidth: 2 })),
    ).toEqual(line({ lineWidth: 2 }));
    expect(groupModified('missing', line({ nulls: 'gap' }))).toBe(true);
    expect(groupModified('axes', line(undefined, { left: { scale: { kind: 'linear' } } }))).toBe(
      true,
    );
    expect(groupModified('axes', line())).toBe(false);
    expect(resetGroup('axes', line(undefined, { left: { label: 'x' } }))).toEqual(line());
  });
});

describe('axes (U7)', () => {
  it('withAxis stores every choice; addRightAxis and removeRightAxis', () => {
    expect(withAxis(line(), 'left', { scale: { kind: 'linear' } }).axes).toEqual({
      left: { scale: { kind: 'linear' } },
    });
    expect(withAxis(line(), 'left', { placement: 'auto' }).axes).toEqual({
      left: { placement: 'auto' },
    });
    expect(
      withAxis(line(undefined, { left: { label: 'x' } }), 'left', { label: undefined }),
    ).toEqual(line());
    const right = addRightAxis(line());
    expect(right.axes).toEqual({ right: {} });
    expect(newStyleErrors(line(), right)).toEqual([]);
    const cleared = withAxis(right, 'right', { label: undefined });
    expect(cleared.axes).toEqual({ right: {} });
    expect(removeRightAxis(cleared)).toEqual(line());
  });
});

// unit:tooltip-options (#583, T27-016, plan §4.3): the Tooltip group stores non-defaults only.
describe('withTooltip stores non-defaults only', () => {
  it('merges, drops the defaults and removes an empty tooltip', () => {
    expect(withTooltip(undefined, { mode: 'single' })).toEqual({ tooltip: { mode: 'single' } });
    expect(withTooltip({ tooltip: { mode: 'single' } }, { sort: 'desc' })).toEqual({
      tooltip: { mode: 'single' },
    });
    expect(withTooltip({ tooltip: { mode: 'single' } }, { mode: 'all' })).toBeUndefined();
    expect(withTooltip({ lineWidth: 2 }, { sort: 'asc' })).toEqual({
      lineWidth: 2,
      tooltip: { sort: 'asc' },
    });
    expect(withTooltip({ tooltip: { mode: 'hidden', sort: 'asc' } }, { sort: undefined })).toEqual(
      { tooltip: { mode: 'hidden' } },
    );
  });

  it('the group is last; groupModified and resetGroup', () => {
    expect(STYLE_GROUPS.at(-1)).toBe('tooltip');
    expect(groupModified('tooltip', line())).toBe(false);
    const set = line({ lineWidth: 2, tooltip: { sort: 'none' } });
    expect(groupModified('tooltip', set)).toBe(true);
    expect(resetGroup('tooltip', set)).toEqual(line({ lineWidth: 2 }));
    // Presets never touch it.
    expect(applyPreset({ tooltip: { mode: 'single' } }, 'area')).toMatchObject({
      tooltip: { mode: 'single' },
    });
  });
});

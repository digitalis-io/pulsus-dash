/**
 * The panel editor's Style section for line panels (plan #411 §3.3, §4; T27 §4.4): collapsible,
 * presets, each group's controls writing only their keys, invalid values shown and not applied,
 * Reset and the change dot, read-only and an older server's refusal (C1–C10, C12).
 */
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { fieldMessage } from '../../boards/fieldMessages';
import { mountStyle } from '../../test/styleSectionKit';

const opts = (v: { options?: unknown } | undefined): unknown => v?.options;

describe('Style section (#411)', () => {
  it('C1: the section toggles', async () => {
    const m = mountStyle({ kind: 'line' });
    const toggle = screen.getByRole('button', { name: 'Style' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    toggle.focus();
    await m.user.keyboard('{Enter}');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('radiogroup', { name: 'Shape' })).toBeNull();
  });

  it('C2: a preset, then any other edit deselects it', async () => {
    const m = mountStyle({ kind: 'line' });
    expect(m.radio('Shape', 'Line')).toBeChecked();
    await m.user.click(m.radio('Shape', 'Stacked'));
    expect(opts(m.last())).toEqual({ fillOpacity: 60, stack: 'normal' });
    expect(m.radio('Shape', 'Stacked')).toBeChecked();
    await m.user.click(m.box('Width'));
    await m.user.keyboard('{ArrowUp}');
    expect(opts(m.last())).toEqual({ fillOpacity: 60, stack: 'normal', lineWidth: 2 });
    for (const r of within(m.group('Shape')).getAllByRole('radio')) expect(r).not.toBeChecked();
  });

  it('C3: Graph', async () => {
    const m = mountStyle({ kind: 'line' });
    expect(screen.queryByRole('textbox', { name: 'Bar width' })).toBeNull();
    await m.user.click(m.radio('Draw style', 'Bars'));
    expect(opts(m.last())).toEqual({ drawStyle: 'bars' });
    await m.user.type(m.box('Bar width'), '0.5');
    expect(opts(m.last())).toEqual({ drawStyle: 'bars', barWidth: 0.5 });
    await m.user.click(m.radio('Bar alignment', 'Before'));
    expect(opts(m.last())).toMatchObject({ barAlignment: 'before' });
    const neg = screen.getByRole('checkbox', { name: 'Negative Y' });
    await m.user.click(neg);
    expect(opts(m.last())).toMatchObject({ transform: 'negativeY' });
    await m.user.click(neg);
    expect(opts(m.last())).not.toHaveProperty('transform');
  });

  it('C4: Line', async () => {
    const m = mountStyle({ kind: 'line' });
    await m.user.click(m.radio('Interpolation', 'Step before'));
    expect(opts(m.last())).toEqual({ lineInterpolation: 'stepBefore' });
    const n = m.calls.length;
    await m.user.type(m.box('Width'), '1');
    expect(opts(m.last())).toMatchObject({ lineWidth: 1 });
    await m.user.type(m.box('Width'), '0');
    expect(opts(m.last())).toMatchObject({ lineWidth: 10 });
    await m.user.type(m.box('Width'), '.5');
    expect(screen.getByText(fieldMessage('board.options.lineWidth.invalid'))).toBeInTheDocument();
    expect(opts(m.last())).toMatchObject({ lineWidth: 10 });
    expect(m.calls.length).toBeGreaterThan(n);
    await m.choose(/Line style$/, 'Dash');
    expect(opts(m.last())).toMatchObject({ lineStyle: 'dash' });
    await m.user.type(m.box('Dash'), '6');
    expect(opts(m.last())).toMatchObject({ dash: [6, 4] });
    await m.user.type(m.box('Gap'), '3');
    expect(opts(m.last())).toMatchObject({ dash: [6, 3] });
    await m.choose(/Line style$/, 'Dot');
    expect(opts(m.last())).toMatchObject({ lineStyle: 'dot' });
    expect(opts(m.last())).not.toHaveProperty('dash');
  });

  it('C5: Fill', async () => {
    const m = mountStyle({ kind: 'line' });
    expect(m.box('Fill opacity')).toHaveAttribute('placeholder', 'Auto');
    const gradient = screen.getByRole('button', { name: /Gradient$/ });
    expect(gradient).toBeDisabled();
    expect(screen.getByText('Set an opacity first')).toBeInTheDocument();
    await m.user.type(m.box('Fill opacity'), '4');
    expect(opts(m.last())).toEqual({ fillOpacity: 4 });
    await m.user.type(m.box('Fill opacity'), '0');
    expect(opts(m.last())).toEqual({ fillOpacity: 40 });
    await m.choose(/Gradient$/, 'Hue');
    expect(opts(m.last())).toEqual({ fillOpacity: 40, gradientMode: 'hue' });
    await m.user.clear(m.box('Fill opacity'));
    expect(opts(m.last())).toBeUndefined();
  });

  it('C6: Stack', async () => {
    const m = mountStyle({ kind: 'line' });
    await m.user.click(m.radio('Stacking', '100 %'));
    expect(opts(m.last())).toEqual({ stack: 'percent' });
    expect(m.box('Stack group')).toHaveAttribute('placeholder', 'A');
    await m.user.type(m.box('Stack group'), 'B');
    expect(opts(m.last())).toEqual({ stack: 'percent', stackGroup: 'B' });
    const n = m.calls.length;
    await m.user.type(m.box('Stack group'), '!');
    expect(screen.getByText(fieldMessage('board.options.stackGroup.invalid'))).toBeInTheDocument();
    expect(m.calls.length).toBe(n);
    await m.user.click(m.radio('Stacking', 'None'));
    expect(opts(m.last())).toBeUndefined();
  });

  it('C7: Points', async () => {
    const m = mountStyle({ kind: 'line' });
    await m.user.click(m.radio('Show points', 'Always'));
    expect(opts(m.last())).toEqual({ showPoints: 'always' });
    await m.user.type(m.box('Point size'), '4');
    const n = m.calls.length;
    await m.user.type(m.box('Point size'), '1');
    expect(screen.getByText(fieldMessage('board.options.pointSize.invalid'))).toBeInTheDocument();
    expect(m.calls.length).toBe(n);
    await m.user.clear(m.box('Point size'));
    await m.user.type(m.box('Point size'), '8');
    expect(opts(m.last())).toEqual({ showPoints: 'always', pointSize: 8 });
  });

  it('C8: Missing data, ordinary query', async () => {
    const m = mountStyle({ kind: 'line' });
    expect(m.radio('Missing values', 'Gaps')).toBeChecked();
    await m.user.click(m.radio('Missing values', 'Connect'));
    expect(opts(m.last())).toEqual({ nulls: 'connect' });
    await m.user.click(m.radio('Missing values', 'Connect below'));
    expect(opts(m.last())).toEqual({ nulls: 'connect', connectBelowMs: 300000 });
    expect(m.box('Connect below')).toHaveValue('5m');
    await m.user.clear(m.box('Connect below'));
    await m.user.type(m.box('Connect below'), '90s');
    expect(opts(m.last())).toEqual({ nulls: 'connect', connectBelowMs: 90000 });
    await m.user.click(m.radio('Missing values', 'Zero'));
    expect(opts(m.last())).toEqual({ nulls: 'zero' });
    await m.user.type(m.box('Break above'), '2m');
    expect(opts(m.last())).toEqual({ nulls: 'zero', gapAboveMs: 120000 });
    await m.user.clear(m.box('Break above'));
    await m.user.type(m.box('Break above'), '2');
    expect(screen.getByText('Use a duration such as 90s, 5m or 1h30m')).toBeInTheDocument();
  });

  it('C8: Missing data, a LogQL count and the stored choices', async () => {
    const a = mountStyle({ kind: 'line' }, { implicitNulls: 'zero' });
    expect(a.radio('Missing values', 'Zero')).toBeChecked();
    expect(screen.getByText('Log line counts draw a missing step as 0')).toBeInTheDocument();
    await a.user.click(a.radio('Missing values', 'Gaps'));
    expect(opts(a.last())).toEqual({ nulls: 'gap' });
  });

  it('C8: a stored zero on a count has no hint', async () => {
    const b = mountStyle({ kind: 'line', options: { nulls: 'zero' } }, { implicitNulls: 'zero' });
    expect(screen.queryByText('Log line counts draw a missing step as 0')).toBeNull();
    await b.user.click(b.radio('Missing values', 'Gaps'));
    expect(opts(b.last())).toEqual({ nulls: 'gap' });
  });

  it('C8: a stored connect below; no answer yet selects nothing', () => {
    const c = mountStyle({ kind: 'line', options: { nulls: 'connect', connectBelowMs: 90000 } });
    expect(c.radio('Missing values', 'Connect below')).toBeChecked();
    expect(c.box('Connect below')).toHaveValue('1m30s');
  });

  it('C8: no answer yet selects nothing', () => {
    const d = mountStyle({ kind: 'line' }, { implicitNulls: null });
    for (const r of within(d.group('Missing values')).getAllByRole('radio')) {
      expect(r).not.toBeChecked();
    }
  });

  it('C9: Reset and the change dots', async () => {
    const m = mountStyle({ kind: 'line', options: { lineWidth: 2 } });
    const lineGroup = screen.getByRole('group', { name: /^Line/ });
    expect(lineGroup.querySelector('legend [data-modified]')).not.toBeNull();
    const reset = screen.getByRole('button', { name: 'Reset Line' });
    expect(reset).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Reset Fill' })).toBeDisabled();
    await m.user.click(reset);
    expect(m.last()).toEqual({ kind: 'line' });
  });

  it("C9: a group's Reset clears only its own errors and resyncs only its own text (r1)", async () => {
    const m = mountStyle({ kind: 'line' });
    const widthError = fieldMessage('board.options.lineWidth.invalid');
    await m.user.type(m.box('Width'), '10.5');
    expect(screen.getByText(widthError)).toBeInTheDocument();
    expect(opts(m.last())).toMatchObject({ lineWidth: 10 });
    await m.user.type(m.box('Fill opacity'), '40');
    await m.user.click(screen.getByRole('button', { name: 'Reset Fill' }));
    expect(opts(m.last())).toEqual({ lineWidth: 10 });
    expect(m.box('Fill opacity')).toHaveValue('');
    // Another group's Reset: Width keeps its text and its error.
    expect(m.box('Width')).toHaveValue('10.5');
    expect(screen.getByText(widthError)).toBeInTheDocument();
    await m.user.click(screen.getByRole('button', { name: 'Reset Line' }));
    expect(m.last()).toEqual({ kind: 'line' });
    expect(m.box('Width')).toHaveValue('');
    expect(screen.queryByText(widthError)).toBeNull();
  });

  it('C9: Reset resyncs rejected text when the stored value did not change (r1)', async () => {
    const m = mountStyle({ kind: 'line' });
    await m.user.click(m.radio('Interpolation', 'Step before'));
    await m.user.type(m.box('Width'), 'x');
    const message = screen.getByText('Enter a number');
    expect(message).toBeInTheDocument();
    expect(opts(m.last())).toEqual({ lineInterpolation: 'stepBefore' });
    await m.user.click(screen.getByRole('button', { name: 'Reset Line' }));
    expect(m.last()).toEqual({ kind: 'line' });
    expect(m.box('Width')).toHaveValue('');
    expect(screen.queryByText('Enter a number')).toBeNull();
  });

  it('C4: Dash and Gap cleared one after the other, without a group reset (r1)', async () => {
    const m = mountStyle({ kind: 'line', options: { lineStyle: 'dash' } });
    await m.user.type(m.box('Dash'), '6');
    await m.user.type(m.box('Gap'), '3');
    expect(opts(m.last())).toEqual({ lineStyle: 'dash', dash: [6, 3] });
    // One blank side takes its placeholder.
    await m.user.clear(m.box('Dash'));
    expect(opts(m.last())).toEqual({ lineStyle: 'dash', dash: [8, 3] });
    expect(m.box('Dash')).toHaveValue('');
    // Both blank remove `dash`.
    await m.user.clear(m.box('Gap'));
    expect(opts(m.last())).toEqual({ lineStyle: 'dash' });
    expect(m.box('Gap')).toHaveValue('');
    // The other order.
    await m.user.type(m.box('Gap'), '2');
    expect(opts(m.last())).toEqual({ lineStyle: 'dash', dash: [8, 2] });
    await m.user.type(m.box('Dash'), '5');
    await m.user.clear(m.box('Gap'));
    expect(opts(m.last())).toEqual({ lineStyle: 'dash', dash: [5, 4] });
    await m.user.clear(m.box('Dash'));
    expect(opts(m.last())).toEqual({ lineStyle: 'dash' });
  });

  it('C9: Reset Line removes only the Line keys and empties Dash and Gap (r1)', async () => {
    const m = mountStyle({
      kind: 'line',
      options: { lineStyle: 'dash', dash: [6, 3], fillOpacity: 40, stack: 'normal' },
    });
    expect(m.box('Dash')).toHaveValue('6');
    await m.user.click(screen.getByRole('button', { name: 'Reset Line' }));
    expect(opts(m.last())).toEqual({ fillOpacity: 40, stack: 'normal' });
    await m.choose(/Line style$/, 'Dash');
    expect(m.box('Dash')).toHaveValue('');
    expect(m.box('Gap')).toHaveValue('');
  });

  it('C10: read-only disables every control', () => {
    mountStyle({ kind: 'line', options: { lineWidth: 2 } }, { readOnly: true });
    const section = screen.getByRole('region', { name: 'Style' });
    for (const r of within(section).getAllByRole('radio')) expect(r).toBeDisabled();
    for (const b of within(section).getAllByRole('textbox')) {
      expect(b.hasAttribute('disabled') || b.hasAttribute('readonly')).toBe(true);
    }
    for (const c of within(section).getAllByRole('checkbox')) expect(c).toBeDisabled();
    for (const b of within(section).getAllByRole('button', { name: /^Reset / })) {
      expect(b).toBeDisabled();
    }
  });

  it('C12: an older server’s refusal shows once under the header', () => {
    const refusal = 'This server does not support these style options yet';
    mountStyle(
      { kind: 'line', axes: { left: { label: 'x' } } },
      { errorAt: (s) => (s === '/axes' ? refusal : null) },
    );
    expect(screen.getAllByText(refusal)).toHaveLength(1);
  });
});

// unit:tooltip-options (#583, VIZ-149, plan §4.3): the Tooltip group's Mode and Sort.
describe('Tooltip group: Mode and Sort', () => {
  it('shows the defaults, stores each choice, and resets', async () => {
    const m = mountStyle({ kind: 'line', options: { stack: 'normal', fillOpacity: 60 } });
    expect(m.radio('Shape', 'Stacked')).toBeChecked();
    // Axes and Tooltip mount two frames after the rest.
    const reset = await screen.findByRole('button', { name: 'Reset Tooltip' });
    expect(m.radio('Mode', 'All')).toBeChecked();
    expect(m.radio('Sort', 'Descending')).toBeChecked();
    expect(reset).toBeDisabled();
    await m.user.click(m.radio('Mode', 'Single'));
    expect(opts(m.last())).toMatchObject({ tooltip: { mode: 'single' } });
    for (const r of within(m.group('Shape')).getAllByRole('radio')) expect(r).not.toBeChecked();
    await m.user.click(m.radio('Sort', 'Ascending'));
    expect(opts(m.last())).toMatchObject({ tooltip: { mode: 'single', sort: 'asc' } });
    expect(m.radio('Sort', 'Ascending')).toBeChecked();
    expect(reset).toBeEnabled();
    await m.user.click(reset);
    expect(opts(m.last())).toEqual({ stack: 'normal', fillOpacity: 60 });
    expect(m.radio('Mode', 'All')).toBeChecked();
  });
});

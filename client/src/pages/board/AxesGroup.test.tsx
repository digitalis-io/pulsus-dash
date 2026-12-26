/**
 * The Style section's Axes group (plan #411 §3.3; T27 §4.4, §6): the scale with the drawn default
 * as its placeholder, limits, label, decimals and placement, every choice stored; a right axis added
 * and removed (A1–A5).
 */
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import { fieldMessage } from '../../boards/fieldMessages';
import { AxesGroup } from './AxesGroup';
import type { DrawnScale } from './StyleSection';

type Vis = DataPanelSpec['vis'];

function mount(
  vis: Vis,
  drawnLeftScale: DrawnScale = 'linear',
  rightDrawn: boolean | null = false,
) {
  const calls: Vis[] = [];
  function Caller() {
    const [v, setV] = useState<Vis>(vis);
    return (
      <AxesGroup
        vis={v}
        readOnly={false}
        drawnLeftScale={drawnLeftScale}
        rightDrawn={rightDrawn}
        errorAt={() => null}
        onEdit={(next) => {
          calls.push(next);
          setV(next);
        }}
      />
    );
  }
  render(<Caller />);
  const user = userEvent.setup();
  const axes = (): unknown => calls.at(-1)?.axes;
  const scale = (): HTMLElement => screen.getByRole('button', { name: /Scale$/ });
  const choose = async (option: string): Promise<void> => {
    await user.click(scale());
    const found = (await screen.findAllByRole('option')).find((x) => x.textContent === option);
    if (found === undefined) throw new Error(`no option ${option}`);
    await user.click(found);
  };
  const box = (name: string): HTMLElement => screen.getByRole('textbox', { name });
  return { calls, user, axes, scale, choose, box };
}

describe('Axes group (#411)', () => {
  it('A1: Scale shows the drawn default, then stores every choice', async () => {
    const m = mount({ kind: 'line' }, 'log10');
    expect(m.scale()).toHaveTextContent('Auto (Log 10)');
    await m.user.click(m.scale());
    for (const o of await screen.findAllByRole('option')) {
      expect(o).toHaveAttribute('aria-selected', 'false');
    }
    await m.user.keyboard('{Escape}');
    await m.choose('Linear');
    expect(m.axes()).toEqual({ left: { scale: { kind: 'linear' } } });
    await m.choose('Log 10');
    expect(m.axes()).toEqual({ left: { scale: { kind: 'log', base: 10 } } });
    await m.choose('Symlog');
    expect(m.axes()).toEqual({ left: { scale: { kind: 'symlog' } } });
    await m.user.type(m.box('Symlog threshold'), '5');
    expect(m.axes()).toEqual({ left: { scale: { kind: 'symlog', linearThreshold: 5 } } });
    await m.user.clear(m.box('Symlog threshold'));
    const n = m.calls.length;
    await m.user.type(m.box('Symlog threshold'), '0');
    expect(screen.getByText(fieldMessage('board.axes.scale.invalid'))).toBeInTheDocument();
    expect(m.calls.length).toBe(n);
  });

  it('A2: a log scale is refused while a limit is 0', async () => {
    const m = mount({ kind: 'line', axes: { left: { softMin: 0 } } });
    await m.choose('Log 10');
    expect(screen.getByText(fieldMessage('board.axes.softMin.invalid'))).toBeInTheDocument();
    expect(m.calls).toHaveLength(0);
  });

  it('A3: limits', async () => {
    const m = mount({ kind: 'line' });
    await m.user.type(m.box('Soft min'), '-5');
    expect(m.axes()).toEqual({ left: { softMin: -5 } });
    await m.user.type(m.box('Soft max'), '200');
    expect(m.axes()).toEqual({ left: { softMin: -5, softMax: 200 } });
    await m.user.type(m.box('Min'), '10');
    expect(m.axes()).toEqual({ left: { softMin: -5, softMax: 200, min: 10 } });
    const n = m.calls.length;
    await m.user.type(m.box('Max'), '5');
    expect(screen.getByText(fieldMessage('board.axes.max.invalid'))).toBeInTheDocument();
    expect(m.calls.length).toBe(n);
    await m.user.type(m.box('Max'), '0');
    expect(m.axes()).toEqual({ left: { softMin: -5, softMax: 200, min: 10, max: 50 } });
  });

  it('A4: label, decimals and placement', async () => {
    const m = mount({ kind: 'line' });
    await m.user.click(m.box('Axis label'));
    await m.user.paste('x'.repeat(65));
    expect(screen.getByText(fieldMessage('board.axes.label.invalid'))).toBeInTheDocument();
    expect(m.calls).toHaveLength(0);
    await m.user.clear(m.box('Axis label'));
    await m.user.type(m.box('Decimals'), '3');
    expect(m.axes()).toEqual({ left: { decimals: 3 } });
    const placement = screen.getByRole('radiogroup', { name: 'Placement' });
    expect(within(placement).getByRole('radio', { name: 'Auto' })).toBeChecked();
    await m.user.click(within(placement).getByRole('radio', { name: 'Hidden' }));
    expect(m.axes()).toEqual({ left: { decimals: 3, placement: 'hidden' } });
    await m.user.click(within(placement).getByRole('radio', { name: 'Auto' }));
    expect(m.axes()).toEqual({ left: { decimals: 3, placement: 'auto' } });
  });

  it('A5: add and remove the right axis', async () => {
    const m = mount({ kind: 'line' });
    expect(screen.queryByRole('radiogroup', { name: 'Axis' })).toBeNull();
    await m.user.click(screen.getByRole('button', { name: 'Add right axis' }));
    expect(m.axes()).toEqual({ right: {} });
    expect(
      within(screen.getByRole('radiogroup', { name: 'Axis' })).getByRole('radio', {
        name: 'Right',
      }),
    ).toBeChecked();
    expect(
      screen.getByText('No series is on this axis yet. Field overrides will place series here.'),
    ).toBeInTheDocument();
    await m.user.type(m.box('Axis label'), 'ms');
    expect(m.axes()).toEqual({ right: { label: 'ms' } });
  });

  it('A5: a stored right axis shows and can be removed', async () => {
    const m = mount({ kind: 'line', axes: { right: { label: 'ms' } } });
    const axis = screen.getByRole('radiogroup', { name: 'Axis' });
    await m.user.click(within(axis).getByRole('radio', { name: 'Right' }));
    expect(m.box('Axis label')).toHaveValue('ms');
    await m.user.click(screen.getByRole('button', { name: 'Remove right axis' }));
    expect(m.calls.at(-1)).toEqual({ kind: 'line' });
    expect(screen.queryByRole('radiogroup', { name: 'Axis' })).toBeNull();
  });

  it('A6: the right axis says it is empty only when it is (#565)', async () => {
    const EMPTY = /^No series is on this axis yet/;
    const right: Vis = { kind: 'line', axes: { right: {} } };
    const at = async (vis: Vis, drawn: boolean | null): Promise<void> => {
      cleanup();
      const m = mount(vis, 'linear', drawn);
      const axis = screen.queryByRole('radiogroup', { name: 'Axis' });
      if (axis !== null) await m.user.click(within(axis).getByRole('radio', { name: 'Right' }));
    };
    await at(right, false);
    expect(screen.getByText(EMPTY)).toHaveTextContent('Overrides');
    await at(right, true);
    expect(screen.queryByText(EMPTY)).toBeNull();
    // Before a result nothing is claimed.
    await at(right, null);
    expect(screen.queryByText(EMPTY)).toBeNull();
    // An override already draws a right axis: it is there to edit, not to add.
    await at({ kind: 'line' }, true);
    expect(screen.queryByRole('button', { name: 'Add right axis' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit right axis' })).toBeInTheDocument();
  });
});

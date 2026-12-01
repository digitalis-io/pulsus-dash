/**
 * `unit:gauge-options-field` (#431; T22 §4.8.2, §4.8.3): the gauge's Reducer, Query type, Layout,
 * Min/Max with the auto scale as placeholder and Bands; the bullet's Target (the unit as suffix, the
 * validator's error inline) and Orientation. Each writes its own key; the default removes it.
 */
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import type { VisOptions } from '../../api/types';
import { BulletOptionsField, GaugeOptionsField } from './GaugeOptionsField';

function mount(kind: 'gauge' | 'bullet', options?: VisOptions, error: string | null = null) {
  const calls: (VisOptions | undefined)[] = [];
  function Caller() {
    const [o, setO] = useState<VisOptions | undefined>(options);
    const Field = kind === 'gauge' ? GaugeOptionsField : BulletOptionsField;
    return (
      <Field
        options={o}
        errorAt={(k) => (k === 'target' ? error : null)}
        readOnly={false}
        scale={{ min: 0, max: 100 }}
        unitSuffix="%"
        onChange={(next) => {
          calls.push(next);
          setO(next);
        }}
      />
    );
  }
  render(<Caller />);
  return { calls, user: userEvent.setup() };
}

describe('unit:gauge-options-field', () => {
  it('a gauge: the defaults, the auto scale as placeholder, and Bands on', () => {
    mount('gauge');
    const q = screen.getByRole('radiogroup', { name: 'Query type' });
    expect(within(q).getByRole('radio', { name: 'Range' })).toBeChecked();
    const layout = screen.getByRole('radiogroup', { name: 'Layout' });
    expect(within(layout).getByRole('radio', { name: 'Single' })).toBeChecked();
    expect(screen.getByRole('textbox', { name: 'Min' })).toHaveAttribute('placeholder', '0');
    expect(screen.getByRole('textbox', { name: 'Max' })).toHaveAttribute('placeholder', '100');
    expect(screen.getByRole('checkbox', { name: 'Bands' })).toBeChecked();
    expect(screen.queryByRole('textbox', { name: /Target/ })).toBeNull();
  });

  it('a gauge: Bands off and Grid write their keys; back to the default removes them', async () => {
    const { calls, user } = mount('gauge');
    await user.click(screen.getByRole('checkbox', { name: 'Bands' }));
    expect(calls.at(-1)).toEqual({ bands: false });
    await user.click(screen.getByRole('radio', { name: 'Grid' }));
    expect(calls.at(-1)).toEqual({ bands: false, layout: 'grid' });
    await user.click(screen.getByRole('checkbox', { name: 'Bands' }));
    expect(calls.at(-1)).toEqual({ layout: 'grid' });
  });

  it('a bullet: Target with the unit suffix writes target; Vertical writes orientation', async () => {
    const { calls, user } = mount('bullet');
    expect(screen.queryByRole('checkbox', { name: 'Bands' })).toBeNull();
    const target = screen.getByRole('textbox', { name: 'Target (%)' });
    await user.type(target, '90');
    expect(calls.at(-1)).toEqual({ target: 90 });
    await user.click(screen.getByRole('radio', { name: 'Vertical' }));
    expect(calls.at(-1)).toEqual({ target: 90, orientation: 'vertical' });
    await user.clear(target);
    expect(calls.at(-1)).toEqual({ orientation: 'vertical' });
  });

  it('a bullet: the validator’s target error shows inline', () => {
    mount('bullet', { target: 150, min: 0, max: 100 }, 'Use a number between Min and Max.');
    expect(screen.getByText('Use a number between Min and Max.')).toBeInTheDocument();
  });
});

/** `unit:bargauge-options-field` (#415; T22 §4.7.8, §4.7.9): Mode, Orientation, Sort, Min/Max, Track. */
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import type { VisOptions } from '../../api/types';
import { BargaugeOptionsField } from './BargaugeOptionsField';

function mount(options?: VisOptions) {
  const calls: (VisOptions | undefined)[] = [];
  function Caller() {
    const [o, setO] = useState<VisOptions | undefined>(options);
    return (
      <BargaugeOptionsField
        options={o}
        errorAt={() => null}
        readOnly={false}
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

const trigger = (label: string): HTMLElement =>
  screen.getByRole('button', { name: new RegExp(`${label}$`) });

describe('unit:bargauge-options-field', () => {
  it('shows the defaults: Gradient, Horizontal, Value descending, the track on', () => {
    mount();
    const mode = screen.getByRole('radiogroup', { name: 'Mode' });
    expect(within(mode).getByRole('radio', { name: 'Gradient' })).toBeChecked();
    expect(within(mode).getAllByRole('radio')).toEqual(
      ['Basic', 'Gradient', 'LCD'].map((name) => within(mode).getByRole('radio', { name })),
    );
    const orientation = screen.getByRole('radiogroup', { name: 'Orientation' });
    expect(within(orientation).getByRole('radio', { name: 'Horizontal' })).toBeChecked();
    expect(trigger('Sort')).toHaveTextContent('Value, descending');
    expect(screen.getByRole('checkbox', { name: 'Track' })).toBeChecked();
    expect(screen.getByRole('textbox', { name: 'Min' })).toHaveValue('');
    expect(screen.getByRole('textbox', { name: 'Max' })).toHaveValue('');
  });

  it('each control writes its key: LCD, Worst first, no track, max 100', async () => {
    const { calls, user } = mount();
    await user.click(screen.getByRole('radio', { name: 'LCD' }));
    expect(calls.at(-1)).toEqual({ mode: 'lcd' });
    await user.click(trigger('Sort'));
    await user.click(await screen.findByRole('option', { name: 'Worst first' }));
    expect(calls.at(-1)).toEqual({ mode: 'lcd', sort: 'worst' });
    await user.click(screen.getByRole('checkbox', { name: 'Track' }));
    expect(calls.at(-1)).toEqual({ mode: 'lcd', sort: 'worst', track: false });
    await user.type(screen.getByRole('textbox', { name: 'Max' }), '100');
    expect(calls.at(-1)).toEqual({ mode: 'lcd', sort: 'worst', track: false, max: 100 });
  });
});

// #551 (T22-020): the Query type control comes first and writes queryType.
describe('bar gauge and histogram: Query type writes queryType', () => {
  it('bar gauge: Instant writes queryType', async () => {
    const { calls, user } = mount();
    const group = screen.getByRole('radiogroup', { name: 'Query type' });
    expect(group.closest('fieldset')?.querySelector('[role="radiogroup"]')).toBe(group);
    await user.click(within(group).getByRole('radio', { name: 'Instant' }));
    expect(calls.at(-1)).toEqual({ queryType: 'instant' });
  });
});

/** The pie's Query type (#551; T22-020): first in the fieldset; Instant disables the Reducer. */
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import type { VisOptions } from '../../api/types';
import { PieOptionsField } from './PieOptionsField';

function mount(options?: VisOptions, lang?: 'promql' | 'logql') {
  const calls: (VisOptions | undefined)[] = [];
  function Caller() {
    const [o, setO] = useState<VisOptions | undefined>(options);
    return (
      <PieOptionsField
        options={o}
        errorAt={() => null}
        readOnly={false}
        {...(lang === undefined ? {} : { lang })}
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

const reducer = (): HTMLElement => screen.getByRole('button', { name: /Reducer$/ });

describe('bar chart and pie: Query type; Instant disables Reducer', () => {
  it('pie: Instant keeps the reducer, disables it; Range removes the key', async () => {
    const { calls, user } = mount({ reducer: 'mean' });
    const group = screen.getByRole('radiogroup', { name: 'Query type' });
    expect(group.closest('fieldset')?.querySelector('[role="radiogroup"]')).toBe(group);
    expect(reducer()).not.toBeDisabled();
    await user.click(within(group).getByRole('radio', { name: 'Instant' }));
    expect(calls.at(-1)).toEqual({ reducer: 'mean', queryType: 'instant' });
    expect(reducer()).toBeDisabled();
  });

  it('pie: Range from an instant panel writes undefined', async () => {
    const { calls, user } = mount({ queryType: 'instant' });
    await user.click(screen.getByRole('radio', { name: 'Range' }));
    expect(calls.at(-1)).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});

// Review r1 (#551): a saved instant on LogQL runs over the range with the reducer.
describe('pie: a saved instant on LogQL', () => {
  it('the Reducer is enabled and an edit keeps queryType', async () => {
    const { calls, user } = mount({ queryType: 'instant' }, 'logql');
    expect(reducer()).not.toBeDisabled();
    await user.click(reducer());
    await user.click(await screen.findByRole('option', { name: 'Max' }));
    expect(calls.at(-1)).toEqual({ queryType: 'instant', reducer: 'max' });
  });
});

// T22 §6.5.3: the four styles, each with a small picture.
describe('pie: Style', () => {
  const styleOf = (name: string): HTMLElement =>
    within(screen.getByRole('radiogroup', { name: 'Style' })).getByRole('radio', { name });

  it('shows the four by name, Dial when nothing is stored', () => {
    mount();
    const group = screen.getByRole('radiogroup', { name: 'Style' });
    expect(
      within(group)
        .getAllByRole('radio')
        .map((r) => r.textContent),
    ).toEqual(['Clean', 'Dial', 'Raised', '3D']);
    expect(styleOf('Dial')).toBeChecked();
    expect(group.querySelectorAll('canvas[aria-hidden="true"]')).toHaveLength(4);
  });

  it('a choice is stored; Dial removes the key', async () => {
    const { calls, user } = mount({ donut: false });
    await user.click(styleOf('3D'));
    expect(calls.at(-1)).toEqual({ donut: false, pieStyle: '3d' });
    expect(styleOf('3D')).toBeChecked();
    await user.click(styleOf('Dial'));
    expect(calls.at(-1)).toEqual({ donut: false });
  });

  it('the arrow keys move between them and Space chooses', async () => {
    const { calls, user } = mount();
    styleOf('Dial').focus();
    await user.keyboard('{ArrowRight}');
    expect(styleOf('Raised')).toHaveFocus();
    await user.keyboard(' ');
    expect(calls.at(-1)).toEqual({ pieStyle: 'raised' });
  });
});

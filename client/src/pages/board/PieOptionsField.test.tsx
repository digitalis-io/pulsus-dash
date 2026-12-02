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

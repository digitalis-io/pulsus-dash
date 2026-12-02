/** The histogram's Query type (#551; T22-020, T21-012): first in the fieldset, with its own hints. */
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import type { VisOptions } from '../../api/types';
import { HistogramOptionsField } from './HistogramOptionsField';

function mount(options?: VisOptions) {
  const calls: (VisOptions | undefined)[] = [];
  function Caller() {
    const [o, setO] = useState<VisOptions | undefined>(options);
    return (
      <HistogramOptionsField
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

describe('bar gauge and histogram: Query type writes queryType', () => {
  it('histogram: Instant writes queryType, with the histogram hints', async () => {
    const { calls, user } = mount();
    const group = screen.getByRole('radiogroup', { name: 'Query type' });
    expect(group.closest('fieldset')?.querySelector('[role="radiogroup"]')).toBe(group);
    expect(screen.getByText('Every sample over the time range, pooled')).toBeInTheDocument();
    await user.click(within(group).getByRole('radio', { name: 'Instant' }));
    expect(calls.at(-1)).toEqual({ queryType: 'instant' });
    expect(
      screen.getByText('One value per series at the end of the time range'),
    ).toBeInTheDocument();
  });
});

/** `unit:stat-query-type-field` (#292): the panel editor's Query type for a stat panel. */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import { StatOptionsField } from './StatOptionsField';

type Vis = DataPanelSpec['vis'];

function mount(vis: Vis) {
  const calls: Vis[] = [];
  function Caller() {
    const [v, setV] = useState<Vis>(vis);
    return (
      <StatOptionsField
        vis={v}
        errorAt={() => null}
        readOnly={false}
        onVis={(next) => {
          calls.push(next);
          setV(next);
        }}
      />
    );
  }
  render(<Caller />);
  return { calls, user: userEvent.setup() };
}

describe('unit:stat-query-type-field', () => {
  it('Range by default; Instant is stored, Range removes the key', async () => {
    const { calls, user } = mount({ kind: 'stat', options: { graphMode: 'none' } });
    expect(screen.getByRole('radio', { name: 'Range' })).toBeChecked();
    await user.click(screen.getByRole('radio', { name: 'Instant' }));
    expect(calls.at(-1)).toEqual({
      kind: 'stat',
      options: { graphMode: 'none', queryType: 'instant' },
    });
    await user.click(screen.getByRole('radio', { name: 'Range' }));
    expect(calls.at(-1)).toEqual({ kind: 'stat', options: { graphMode: 'none' } });
  });

  it('shows the saved instant', () => {
    mount({ kind: 'stat', options: { queryType: 'instant' } });
    expect(screen.getByRole('radio', { name: 'Instant' })).toBeChecked();
    expect(screen.getByRole('radiogroup', { name: 'Query type' })).toBeInTheDocument();
  });
});

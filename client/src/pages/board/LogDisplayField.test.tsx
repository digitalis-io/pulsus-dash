/** `unit:log-display-field` (#298): the panel editor's log display options for a Logs panel. */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import { LogDisplayField } from './LogDisplayField';

type Vis = DataPanelSpec['vis'];

/** A stateful caller: every `onVis` is recorded and applied. */
function mount(vis: Vis = { kind: 'logs' }) {
  const calls: Vis[] = [];
  function Caller() {
    const [v, setV] = useState<Vis>(vis);
    return (
      <LogDisplayField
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

describe('unit:log-display-field', () => {
  it('stores only what differs from the defaults', async () => {
    const { calls, user } = mount();
    expect(screen.getByRole('radio', { name: 'Newest first' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Wrap lines' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Show level' })).toBeChecked();
    await user.click(screen.getByRole('radio', { name: 'Oldest first' }));
    expect(calls.at(-1)).toEqual({ kind: 'logs', options: { order: 'oldest' } });
    await user.click(screen.getByRole('checkbox', { name: 'Wrap lines' }));
    await user.click(screen.getByRole('checkbox', { name: 'Show level' }));
    expect(calls.at(-1)).toEqual({
      kind: 'logs',
      options: { order: 'oldest', wrap: true, level: 'none' },
    });
    await user.type(screen.getByRole('textbox', { name: 'Row labels' }), 'app, pod');
    expect(calls.at(-1)).toEqual({
      kind: 'logs',
      options: { order: 'oldest', wrap: true, level: 'none', rowLabels: ['app', 'pod'] },
    });
    await user.clear(screen.getByRole('textbox', { name: 'Row labels' }));
    await user.click(screen.getByRole('radio', { name: 'Newest first' }));
    await user.click(screen.getByRole('checkbox', { name: 'Wrap lines' }));
    await user.click(screen.getByRole('checkbox', { name: 'Show level' }));
    expect(calls.at(-1)).toEqual({ kind: 'logs' });
  });

  it('shows the saved options', () => {
    mount({
      kind: 'logs',
      options: { wrap: true, order: 'oldest', rowLabels: ['app', 'pod'], level: 'none' },
    });
    expect(screen.getByRole('radio', { name: 'Oldest first' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Wrap lines' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Show level' })).not.toBeChecked();
    expect(screen.getByRole('textbox', { name: 'Row labels' })).toHaveValue('app, pod');
  });
});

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

// The log-view version (#370, T26-010): Show minimap and Prettify JSON.
describe('unit:log-display-field log view', () => {
  it('Show minimap and Prettify JSON write only what differs from the defaults', async () => {
    const { calls, user } = mount();
    const minimap = screen.getByRole('checkbox', { name: 'Show minimap' });
    const pretty = screen.getByRole('checkbox', { name: 'Prettify JSON' });
    expect(minimap).toBeChecked();
    expect(pretty).not.toBeChecked();
    await user.click(minimap);
    expect(calls.at(-1)).toEqual({ kind: 'logs', options: { minimap: false } });
    await user.click(pretty);
    expect(calls.at(-1)).toEqual({ kind: 'logs', options: { minimap: false, prettify: true } });
    await user.click(minimap);
    await user.click(pretty);
    expect(calls.at(-1)).toEqual({ kind: 'logs' });
  });

  it('shows the saved minimap and prettify', () => {
    mount({ kind: 'logs', options: { minimap: false, prettify: true } });
    expect(screen.getByRole('checkbox', { name: 'Show minimap' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Prettify JSON' })).toBeChecked();
  });
});

// The log-dedupe version (#372, T26-025): the Dedupe select writes only a value other than Off.
describe('unit:log-display-field dedupe', () => {
  it('Dedupe writes only a value other than Off', async () => {
    const { calls, user } = mount();
    const select = screen.getByRole('button', { name: /Dedupe/ });
    expect(select).toHaveTextContent('Off');
    await user.click(select);
    await user.click(await screen.findByRole('option', { name: 'Numbers' }));
    expect(calls.at(-1)).toEqual({ kind: 'logs', options: { dedupe: 'numbers' } });
    await user.click(screen.getByRole('button', { name: /Dedupe/ }));
    await user.click(await screen.findByRole('option', { name: 'Off' }));
    expect(calls.at(-1)).toEqual({ kind: 'logs' });
  });

  it('shows the saved dedupe', () => {
    mount({ kind: 'logs', options: { dedupe: 'signature' } });
    expect(screen.getByRole('button', { name: /Dedupe/ })).toHaveTextContent('Signature');
  });
});

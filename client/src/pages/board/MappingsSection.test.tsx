/**
 * unit:mappings-section (#423; VIZ-141, VIZ-144, T28 §4.2): the panel editor's section Mappings stores the defaults of
 * every field, beside the text of a value that isn't there, and takes nothing else away.
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { FieldValues } from '../../boards/fieldValues';
import type { Vis } from '../../test/fieldsSectionKit';
import { MappingsSection } from './MappingsSection';

afterEach(cleanup);

const values = (...vs: number[]): FieldValues => ({
  counted: true,
  numbers: new Map(vs.map((v, i) => [String(i), [v]])),
  texts: new Map(),
});

function mount(vis: Vis, v: FieldValues | null = null) {
  const calls: Vis[] = [];
  function Caller() {
    const [now, setNow] = useState(vis);
    return (
      <MappingsSection
        vis={now}
        infos={null}
        values={v}
        errorAt={() => null}
        readOnly={false}
        onVis={(next) => {
          calls.push(next);
          setNow(next);
        }}
      />
    );
  }
  render(<Caller />);
  return { user: userEvent.setup(), calls };
}

describe('unit:mappings-section', () => {
  it('stores the defaults, beside what is there', async () => {
    const m = mount(
      {
        kind: 'stat',
        unit: { id: 'percentUnit' },
        fields: {
          defaults: { decimals: 1 },
          overrides: [{ match: { by: 'name', name: 'a' }, set: { decimals: 2 } }],
        },
      },
      values(0.8, 0.8, 1),
    );
    await m.user.click(screen.getByRole('button', { name: '0.8, 2 times: add a mapping' }));
    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: 'Show' })).toHaveFocus();
    });
    await m.user.keyboard('most');
    expect(m.calls.at(-1)?.fields).toEqual({
      defaults: { decimals: 1, mappings: [{ match: { kind: 'value', value: 0.8 }, text: 'most' }] },
      overrides: [{ match: { by: 'name', name: 'a' }, set: { decimals: 2 } }],
    });
    // In the panel's unit and decimals.
    expect(screen.getByText('0.8 is 80.0 %')).toBeInTheDocument();
    await m.user.type(screen.getByRole('textbox', { name: 'No value shows as' }), 'gone');
    expect(m.calls.at(-1)?.fields?.defaults).toMatchObject({ noValue: 'gone', decimals: 1 });
    await m.user.clear(screen.getByRole('textbox', { name: 'No value shows as' }));
    expect(m.calls.at(-1)?.fields?.defaults).not.toHaveProperty('noValue');
  });

  it('thresholds and the mean speak where they apply', () => {
    const vis: Vis = {
      kind: 'stat',
      options: { reducer: 'mean' },
      thresholds: { direction: 'below', steps: [{ value: 0, state: 'failing', label: '' }] },
      fields: {
        defaults: {
          mappings: [0, 1].map((value) => ({
            match: { kind: 'value', value },
            text: 'x',
            colour: { role: 'state', state: 'ok' },
          })),
        },
      },
    };
    mount(vis);
    expect(document.body).toHaveTextContent('Thresholds call 0 failing.');
    expect(document.body).toHaveTextContent('The panel shows the mean.');
    cleanup();
    mount({ ...vis, kind: 'line', options: {} });
    expect(document.body).not.toHaveTextContent('Thresholds call');
    expect(document.body).toHaveTextContent('Colours don’t show on a time chart.');
  });

  it('folded and open again: what is typed is there', async () => {
    const m = mount({ kind: 'stat' });
    await m.user.type(screen.getByRole('textbox', { name: 'When' }), '80%');
    for (let i = 0; i < 2; i++)
      await m.user.click(screen.getByRole('button', { name: 'Mappings' }));
    expect(screen.getByRole('textbox', { name: 'When' })).toHaveValue('80%');
  });

  it('closed, it still says how many', async () => {
    const m = mount({
      kind: 'stat',
      fields: { defaults: { mappings: [{ match: { kind: 'value', value: 0 }, text: 'x' }] } },
    });
    await m.user.click(screen.getByRole('button', { name: 'Mappings' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByText('1')).toBeInTheDocument();
  });
});

/**
 * `unit:clock-editor` (#199, T24 §5.1): the Clock editor writes only non-default keys; Add zone,
 * Remove, Seconds, Date, Hours and the countdown; the preview is a named region.
 */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import type { WidgetPanelSpec } from '../../api/types';
import { clockOptions } from '../spec';
import { ClockEditorBody, clockVis } from './ClockEditorBody';

function mount(vis: WidgetPanelSpec['vis']) {
  const calls: WidgetPanelSpec['vis'][] = [];
  function Host() {
    const [v, setV] = useState(vis);
    return (
      <ClockEditorBody
        panel={{ id: 'p-1', title: 'Clocks', grid: { x: 0, y: 0, w: 4, h: 6 }, vis: v }}
        title="Clocks"
        pointer="/panels/0"
        fields={[]}
        readOnly={false}
        original={vis}
        onVis={(next) => {
          calls.push(next);
          setV(next);
        }}
      />
    );
  }
  render(<Host />);
  return { calls, user: userEvent.setup() };
}

describe('unit:clock-editor', () => {
  it('the defaults are no options at all', () => {
    expect(clockVis(clockOptions())).toEqual({});
  });

  it('Add zone, Seconds, Hours and Remove write their keys', async () => {
    const { calls, user } = mount({ kind: 'clock' });
    expect(screen.getByRole('region', { name: 'Preview: Clocks' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add zone' }));
    expect(calls.at(-1)).toEqual({
      kind: 'clock',
      options: {
        zones: [
          { tz: '', label: '' },
          { tz: 'UTC', label: '' },
        ],
      },
    });
    await user.click(screen.getByRole('checkbox', { name: 'Seconds' }));
    await user.click(screen.getByRole('radio', { name: '12 h' }));
    expect(calls.at(-1)?.options).toMatchObject({ seconds: true, hourCycle: 'h12' });
    await user.click(screen.getByRole('button', { name: 'Remove zone 2' }));
    expect(calls.at(-1)?.options?.zones).toBeUndefined();
    expect(screen.getByRole('button', { name: 'Remove zone 1' })).toBeDisabled();
  });

  it('the countdown: on, with an after of Hide; off removes it', async () => {
    const { calls, user } = mount({ kind: 'clock' });
    await user.click(screen.getByRole('checkbox', { name: 'Count down to a time' }));
    expect(calls.at(-1)?.options?.countdown).toMatchObject({
      after: 'countUp',
      label: 'Maintenance',
    });
    await user.click(screen.getByRole('radio', { name: 'Hide' }));
    expect(calls.at(-1)?.options?.countdown?.after).toBe('hide');
    await user.click(screen.getByRole('checkbox', { name: 'Count down to a time' }));
    expect(calls.at(-1)).toEqual({ kind: 'clock' });
  });
});

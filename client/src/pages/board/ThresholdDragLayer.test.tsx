/**
 * Drag-to-create on a board panel (#673 §4.5; VIZ-059 AC, r1 #6): each display threshold step has
 * a tabbable handle; keys or a drag move a ghost, and release or Enter asks to create an alert at
 * that value; Esc drops it; the board spec never changes.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import { AlertAuthoringContext, type AlertAuthoring } from '../../alerts/authoring';
import { LINEAR } from '../../vis/axes';
import { summaryOf } from '../../test/backtestKit';
import { ThresholdDragLayer } from './ThresholdDragLayer';

afterEach(cleanup);

const LINE: DataPanelSpec = {
  id: 'p-1',
  title: 'Latency',
  grid: { x: 0, y: 0, w: 6, h: 8 },
  queries: [{ ref: 'A', lang: 'promql', text: 'latency' }],
  vis: {
    kind: 'line',
    unit: { id: 'seconds' },
    thresholds: { direction: 'above', steps: [{ value: 1.5, state: 'degraded', label: '' }] },
  },
};

function mount(panel: DataPanelSpec, o: { saved?: boolean; editing?: boolean } = {}) {
  const open = vi.fn<AlertAuthoring['open']>();
  const authoring: AlertAuthoring = {
    request: null,
    open,
    close: () => undefined,
    board: { uid: 'b-1', title: 'Board', version: 3 },
    savedPanel: () => (o.saved === false ? null : panel),
  };
  const before = structuredClone(panel);
  render(
    <AlertAuthoringContext.Provider value={authoring}>
      <div style={{ position: 'relative' }}>
        <ThresholdDragLayer
          panel={panel}
          summary={summaryOf(0, 3)}
          scale={LINEAR}
          editing={o.editing ?? false}
        />
      </div>
    </AlertAuthoringContext.Provider>,
  );
  return { open, before, user: userEvent.setup() };
}

describe('drag to create (#673 §4.5)', () => {
  it('drag to create', async () => {
    for (const kind of ['line', 'bars'] as const) {
      const panel = { ...LINE, vis: { ...LINE.vis, kind } };
      const { open, before, user } = mount(panel);
      await user.tab();
      const handle = screen.getByRole('slider', { name: 'Threshold 1.5 s' });
      expect(handle).toHaveFocus();
      await user.keyboard('{ArrowUp}{Enter}');
      expect(await screen.findByRole('button', { name: 'Create alert at 1.53 s' })).toBeTruthy();
      await user.keyboard('{Escape}');
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: /^Create alert at/ })).toBeNull();
      });
      expect(open).not.toHaveBeenCalled();
      // 1.7 is at y 96.67 on 0–3 over y 10–210.
      fireEvent.pointerDown(handle, { pointerId: 1, clientY: 110, button: 0 });
      fireEvent.pointerMove(handle, { pointerId: 1, clientY: 96.67 });
      fireEvent.pointerUp(handle, { pointerId: 1, clientY: 96.67 });
      await user.click(await screen.findByRole('button', { name: 'Create alert at 1.7 s' }));
      expect(open).toHaveBeenCalledWith({
        kind: 'create',
        panelId: 'p-1',
        threshold: { value: 1.7, op: 'above' },
      });
      expect(panel).toEqual(before);
      cleanup();
    }

    const blocked = mount(LINE, { saved: false });
    await blocked.user.tab();
    await blocked.user.keyboard('{Enter}');
    expect(await screen.findByRole('button', { name: 'Create alert at 1.5 s' })).toBeDisabled();
    expect(screen.getByText('Save the board first: an alert links to a saved panel')).toBeTruthy();
    cleanup();

    mount(LINE, { editing: true });
    expect(screen.queryByRole('slider')).toBeNull();
    cleanup();
    mount({ ...LINE, vis: { kind: 'line' } });
    expect(screen.queryByRole('slider')).toBeNull();
  });
});

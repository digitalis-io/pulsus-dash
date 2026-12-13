/**
 * The drawer's rule switcher (#673 §4.3; issue AC 7): the panel's linked rules; a clean draft
 * switches at once, a dirty one asks first; nothing switches while a save is under way.
 */
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AlertRuleOverlay } from '../../api/types';
import { AlertAuthoringContext, type AlertAuthoring } from '../../alerts/authoring';
import { BoardAlertsContext, NO_BOARD_ALERTS, type PanelRule } from '../../alerts/boardAlerts';
import { RuleSwitcher } from './RuleSwitcher';

afterEach(cleanup);

const rule = (uid: string, title: string): PanelRule =>
  ({
    rule: { uid, title, severity: 'SEV2', state: 'normal' } as unknown as AlertRuleOverlay,
    panel: { panel: 'p-1', refs: ['A'], link: { state: 'inSync' } },
  }) as PanelRule;

function mount(o: { dirty?: boolean; frozen?: boolean } = {}) {
  const open = vi.fn<AlertAuthoring['open']>();
  const authoring: AlertAuthoring = {
    request: { kind: 'edit', panelId: 'p-1', uid: 'r-1' },
    open,
    close: () => undefined,
    board: { uid: 'b-1', title: 'Board', version: 3 },
    savedPanel: () => null,
  };
  render(
    <AlertAuthoringContext.Provider value={authoring}>
      <BoardAlertsContext.Provider
        value={{
          ...NO_BOARD_ALERTS,
          byPanel: new Map([['p-1', [rule('r-1', 'Slow p99'), rule('r-2', 'Errors high')]]]),
        }}
      >
        <RuleSwitcher
          panelId="p-1"
          current="r-1"
          title="Slow p99"
          dirty={o.dirty ?? false}
          frozen={o.frozen ?? false}
        />
      </BoardAlertsContext.Provider>
    </AlertAuthoringContext.Provider>,
  );
  return { open, user: userEvent.setup() };
}

const pick = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  await user.click(screen.getByRole('button', { name: /^Rule/ }));
  await user.click(await screen.findByRole('option', { name }));
};

describe('rule switcher (#673 §4.3)', () => {
  it('switcher', async () => {
    const clean = mount();
    await clean.user.click(screen.getByRole('button', { name: /^Rule/ }));
    const names = (await screen.findAllByRole('option')).map((o) => o.textContent);
    expect(names).toEqual(expect.arrayContaining(['Slow p99', 'Errors high']));
    await clean.user.click(screen.getByRole('option', { name: 'Errors high' }));
    expect(clean.open).toHaveBeenCalledWith({ kind: 'edit', panelId: 'p-1', uid: 'r-2' });
    cleanup();

    const dirty = mount({ dirty: true });
    await pick(dirty.user, 'Errors high');
    const ask = await screen.findByRole('dialog', { name: 'Discard changes to Slow p99?' });
    await dirty.user.click(within(ask).getByRole('button', { name: 'Keep editing' }));
    expect(dirty.open).not.toHaveBeenCalled();
    await pick(dirty.user, 'Errors high');
    const again = await screen.findByRole('dialog', { name: 'Discard changes to Slow p99?' });
    await dirty.user.click(within(again).getByRole('button', { name: 'Discard and switch' }));
    expect(dirty.open).toHaveBeenCalledWith({ kind: 'edit', panelId: 'p-1', uid: 'r-2' });
    cleanup();

    mount({ frozen: true });
    expect(screen.getByRole('button', { name: /^Rule/ })).toBeDisabled();
  });
});

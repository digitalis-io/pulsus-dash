/**
 * The Inspector's Alerts section (ALR-094, #526 §4.4): the inspected panel's linked rules in the
 * list's rows (state, title, severity, chip, link state and actions); nothing for a panel without
 * rules or after a failed read.
 */
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { BoardAlertsContext, type BoardAlerts, type PanelRule } from '../alerts/boardAlerts';
import { panelRule } from '../test/overlayFixtures';
import { AlertsSection } from './AlertsSection';

function alerts(rules: readonly PanelRule[], failed = false): BoardAlerts {
  return {
    byPanel: new Map(failed ? [] : [['p-1', rules]]),
    failed,
    personal: false,
    board: 'b-1',
    tenant: 'demo',
    formats: new Map(),
    announce: () => undefined,
    titles: new Map([['p-1', 'Latency']]),
  };
}

function show(value: BoardAlerts, panelId: string | null = 'p-1') {
  return render(
    <MemoryRouter>
      <BoardAlertsContext.Provider value={value}>
        <AlertsSection panelId={panelId} />
      </BoardAlertsContext.Provider>
    </MemoryRouter>,
  );
}

describe('Inspector alerts section', () => {
  it('lists the panel’s rules as the list does', () => {
    show(
      alerts([
        panelRule({ uid: 'r-1', state: 'firing' }),
        panelRule({
          uid: 'r-2',
          title: 'checkout errors',
          panels: [{ panel: 'p-1', refs: ['A'], link: { state: 'drifted', drift: 'both' } }],
        }),
      ]),
    );
    const section = screen.getByRole('region', { name: 'Alerts' });
    const rows = within(section).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('● Firing');
    expect(rows[0]).toHaveTextContent('⚠ SEV2 > 1.5 · 5m');
    expect(rows[1]).toHaveTextContent('≠ Panel query changed since this alert was created');
    expect(rows[1]).toHaveTextContent('≠ This chart shows a different query');
    expect(within(rows[1] as HTMLElement).getByRole('link', { name: 'Re-sync…' })).toHaveAttribute(
      'href',
      '/t/demo/alerts/rules/r-2#links',
    );
  });

  it('shows nothing without rules, outside a panel or after a failure', () => {
    const a = show(alerts([]));
    expect(screen.queryByRole('region', { name: 'Alerts' })).toBeNull();
    a.unmount();
    const b = show(alerts([panelRule()]), null);
    expect(screen.queryByRole('region', { name: 'Alerts' })).toBeNull();
    b.unmount();
    show(alerts([panelRule()], true));
    expect(screen.queryByRole('region', { name: 'Alerts' })).toBeNull();
  });
});

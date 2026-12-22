/**
 * Explore's alert tool (#647 §4.2; ALR-040): the badge of the covering rules, the list (state,
 * title, severity, chip, "Matches ref B" for a match off ref A, the note of a threshold on another
 * query, Open rule) opened at a rule with focus on its row and Esc back to the opener, and the
 * "Alerts unavailable" chip after a failed read.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExploreAlerts } from '../../alerts/exploreAlerts';
import type { PanelRule } from '../../alerts/boardAlerts';
import { overlayRule } from '../../test/overlayFixtures';
import { ExploreAlertsTool } from './ExploreAlerts';
import { focusIn } from '../../test/focusIn';

afterEach(cleanup);

const explore = (refs: string[]) => ({
  panel: 'explore',
  refs,
  link: { state: 'inSync' as const },
});
const ON_B = overlayRule({
  uid: 'r-b',
  title: 'checkout errors on B',
  state: 'firing',
  condition: { type: 'threshold', ref: 'B', op: 'above', value: 0.05 },
  queryRefs: ['A', 'B'],
  panels: [explore(['B'])],
});
const NOTED = overlayRule({
  uid: 'r-c',
  title: 'checkout ratio',
  severity: 'SEV3',
  condition: { type: 'threshold', ref: 'C', op: 'above', value: 0.05 },
  queryRefs: ['A', 'B', 'C'],
  panels: [explore(['A'])],
});
const RULES: readonly PanelRule[] = [ON_B, NOTED].map((rule) => ({
  rule,
  panel: rule.panels[0] ?? explore(['A']),
}));
const ALERTS: ExploreAlerts = { rules: RULES, failed: false, tenant: 'demo' };

function Harness({
  alerts,
  open = false,
  focusRule = null,
}: {
  alerts: ExploreAlerts;
  open?: boolean;
  focusRule?: string | null;
}) {
  const [isOpen, setOpen] = useState(open);
  return (
    <MemoryRouter>
      <button type="button">before</button>
      <ExploreAlertsTool
        alerts={alerts}
        unit={null}
        isOpen={isOpen}
        onOpenChange={setOpen}
        focusRule={focusRule}
      />
    </MemoryRouter>
  );
}

const frame = (): Promise<void> =>
  act(async () => {
    await new Promise((r) => {
      requestAnimationFrame(() => {
        r(null);
      });
    });
  });

describe('ExploreAlertsTool', () => {
  it('the badge opens the list: rows, chips, the matched ref, the note, Open rule; Esc back', async () => {
    render(<Harness alerts={ALERTS} />);
    const badge = screen.getByRole('button', { name: 'Alerts: Firing, 2 rules' });
    expect(badge).toHaveTextContent('● Firing 2');
    badge.focus();
    fireEvent.click(badge);
    const list = await screen.findByRole('dialog', { name: 'Alerts on this query' });
    const rows = list.querySelectorAll('[data-alert-rule]');
    expect([...rows].map((r) => r.getAttribute('data-alert-rule'))).toEqual(['r-b', 'r-c']);
    const b = within(rows[0] as HTMLElement);
    expect(rows[0]).toHaveTextContent('checkout errors on B');
    expect(rows[0]).toHaveTextContent('⚠ SEV2 > 0.05 · 5m');
    expect(b.getByText('Matches ref B')).toBeInTheDocument();
    expect(rows[0]).not.toHaveTextContent('Threshold on');
    expect(rows[1]).toHaveTextContent('Threshold on query C');
    expect(rows[1]).not.toHaveTextContent('Matches ref');
    expect(b.getByRole('link', { name: 'Open rule' })).toHaveAttribute(
      'href',
      '/t/demo/alerts/rules/r-b',
    );
    // No board actions in Explore.
    expect(within(list).queryByRole('button', { name: 'Detach' })).toBeNull();
    await focusIn(() => list);
    fireEvent.keyDown(document.activeElement ?? list, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Alerts on this query' })).toBeNull();
      expect(badge).toHaveFocus();
    });
  });

  it('opened at a rule: its row takes focus', async () => {
    render(<Harness alerts={ALERTS} open focusRule="r-c" />);
    const list = await screen.findByRole('dialog', { name: 'Alerts on this query' });
    await frame();
    await frame();
    expect(list.querySelector('[data-alert-rule="r-c"]')).toHaveFocus();
  });

  it('no rules: nothing; a failed read: the unavailable chip', () => {
    const { container, rerender } = render(
      <Harness alerts={{ rules: [], failed: false, tenant: 'demo' }} />,
    );
    expect(container.querySelector('[data-alert-badge]')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    rerender(<Harness alerts={{ rules: [], failed: true, tenant: 'demo' }} />);
    const chip = screen.getByRole('status');
    expect(chip).toHaveTextContent('Alerts unavailable');
    expect(chip.getAttribute('title')).toMatch(/\S/);
    expect(container.querySelector('[data-alert-badge]')).toBeNull();
  });
});

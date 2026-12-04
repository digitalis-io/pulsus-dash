import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { emptyDraft, type RuleDraft } from '../../alerts/draft';
import { ConditionBuilder } from './ConditionBuilder';

afterEach(cleanup);

function Host({ initial }: { initial: RuleDraft }) {
  const [d, set] = useState(initial);
  return (
    <ConditionBuilder
      draft={d}
      onChange={(patch) => {
        set((x) => ({ ...x, ...patch }));
      }}
      errorOf={() => null}
    />
  );
}

describe('conditions UI (#528 §4.1, §4.5, ALR-100)', () => {
  it('disables Anomaly and SLO burn with their reasons, and arrows skip them', async () => {
    const user = userEvent.setup();
    render(<Host initial={emptyDraft('demo', 'demo', '')} />);
    const group = screen.getByRole('radiogroup', { name: 'Condition' });
    const anomaly = within(group).getByRole('radio', { name: 'Anomaly' });
    const slo = within(group).getByRole('radio', { name: 'SLO burn' });
    expect(
      anomaly.hasAttribute('disabled') || anomaly.getAttribute('aria-disabled') === 'true',
    ).toBe(true);
    expect(slo.hasAttribute('disabled') || slo.getAttribute('aria-disabled') === 'true').toBe(true);
    const reason = (el: HTMLElement) =>
      (el.getAttribute('aria-describedby') ?? '')
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ');
    expect(reason(anomaly)).toContain('Anomaly needs an entity signal with a baseline');
    expect(reason(slo)).toContain('SLO burn needs an SLO');

    const threshold = within(group).getByRole('radio', { name: 'Threshold' });
    threshold.focus();
    await user.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}');
    expect(document.activeElement).toBe(within(group).getByRole('radio', { name: 'No data' }));
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).not.toBe(anomaly);
    expect(document.activeElement).not.toBe(slo);
  });

  it('shows the fields of each type; No data policy does not apply to No data', async () => {
    const user = userEvent.setup();
    render(<Host initial={emptyDraft('demo', 'demo', '')} />);
    expect(screen.getByRole('textbox', { name: 'Threshold value' })).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: 'Range' }));
    expect(screen.getByRole('textbox', { name: 'Low value' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'High value' })).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: 'Change' }));
    expect(screen.getByRole('textbox', { name: 'Change by' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Over' })).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: 'No data' }));
    expect(screen.queryByRole('textbox', { name: 'Threshold value' })).toBeNull();
    expect(screen.getByText('Does not apply')).toBeTruthy();
  });
});

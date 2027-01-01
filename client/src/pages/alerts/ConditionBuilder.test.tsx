import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { FieldError } from '../../api/types';
import { checkDraft, emptyDraft, specFromDraft, type RuleDraft } from '../../alerts/draft';
import { errorTarget } from '../../alerts/fieldErrors';
import { checkRuleSpec } from '../../alerts/spec';
import { ConditionBuilder, noDataHint, stoppedHint } from './ConditionBuilder';
import { errorsByTarget, focusTarget, targetKey } from './ErrorSummary';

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
  it('disables Anomaly with its reason, and arrows skip it', async () => {
    const user = userEvent.setup();
    render(<Host initial={emptyDraft('demo', 'demo', '')} />);
    const group = screen.getByRole('radiogroup', { name: 'Condition' });
    const anomaly = within(group).getByRole('radio', { name: 'Anomaly' });
    const slo = within(group).getByRole('radio', { name: 'SLO burn' });
    expect(
      anomaly.hasAttribute('disabled') || anomaly.getAttribute('aria-disabled') === 'true',
    ).toBe(true);
    expect(slo.hasAttribute('disabled') || slo.getAttribute('aria-disabled') === 'true').toBe(
      false,
    );
    const reason = (el: HTMLElement) =>
      (el.getAttribute('aria-describedby') ?? '')
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ');
    expect(reason(anomaly)).toContain('Anomaly needs an entity signal with a baseline');

    const threshold = within(group).getByRole('radio', { name: 'Threshold' });
    threshold.focus();
    await user.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}');
    expect(document.activeElement).toBe(within(group).getByRole('radio', { name: 'No data' }));
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).not.toBe(anomaly);
  });

  it('shows the fields of each type; a No data condition is not asked about missing data', async () => {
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
    expect(screen.queryByRole('checkbox', { name: 'Also tell me when the data stops' })).toBeNull();
  });

  it('tells of missing data only when asked, and says after how long', async () => {
    const user = userEvent.setup();
    const d = emptyDraft('demo', 'demo', '');
    const view = render(<Host initial={d} />);
    const box = screen.getByRole('checkbox', { name: 'Also tell me when the data stops' });
    expect((box as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText(/^Once it has been gone for 5m\./)).toBeTruthy();
    await user.click(box);
    expect((box as HTMLInputElement).checked).toBe(true);
    view.unmount();
    expect(noDataHint({ for: '0', interval: '1m' })).toContain(
      'three checks in a row found none (3m)',
    );
    expect(noDataHint({ for: '2m', interval: '1m' })).toContain('(3m)');
    expect(noDataHint({ for: '3m', interval: '1m' })).toContain('gone for 3m.');
    expect(noDataHint({ for: '', interval: '1m' })).toContain('the time in For');
    // And what becomes of an alert that fires: held for an hour, or for as long as `for` when that is longer.
    expect(stoppedHint({ for: '5m', interval: '1m', noDataAlert: false })).toContain(
      'after 1h without data',
    );
    expect(stoppedHint({ for: '0', interval: '1h', noDataAlert: false })).toContain('after 2h');
    expect(stoppedHint({ for: '2h', interval: '1m', noDataAlert: false })).toContain(
      'after 2h without data',
    );
    expect(stoppedHint({ for: '5m', interval: '1m', noDataAlert: true })).toContain(
      'becomes No data',
    );
  });

  it('folds away what a failing query does, unless it was changed', async () => {
    const user = userEvent.setup();
    const d = emptyDraft('demo', 'demo', '');
    const view = render(<Host initial={d} />);
    const fold = () => document.querySelector('details');
    expect(fold()?.open).toBe(false);
    await user.click(screen.getByText('When the query fails', { selector: 'summary' }));
    expect(fold()?.open).toBe(true);
    expect(screen.getByRole('button', { name: /Tell me after two failed checks/ })).toBeTruthy();
    view.unmount();
    render(<Host initial={{ ...d, error: 'keepLast' }} />);
    expect(fold()?.open).toBe(true);
  });

  it('burn fields', async () => {
    const user = userEvent.setup();
    const server: FieldError[] = [];
    function BurnHost() {
      const [d, set] = useState<RuleDraft>({
        ...emptyDraft('demo', 'demo', 'payments'),
        title: 'Burn',
        queries: [{ ref: 'A', kind: 'query', text: 'ratio' }],
      });
      const own = checkDraft(d);
      const errors = [...server, ...(own.length > 0 ? own : checkRuleSpec(specFromDraft(d)))];
      const byTarget = errorsByTarget(errors, d);
      return (
        <div data-testid="root">
          <ConditionBuilder
            draft={d}
            onChange={(patch) => {
              set((x) => ({ ...x, ...patch }));
            }}
            errorOf={(k) => byTarget.get(k) ?? null}
          />
        </div>
      );
    }
    const view = render(<BurnHost />);
    await user.click(screen.getByRole('radio', { name: 'SLO burn' }));
    expect(screen.getByRole('textbox', { name: 'Objective' })).toHaveProperty('value', '99.9');
    const cells = (name: string) =>
      screen.getAllByRole('textbox', { name: new RegExp(`^${name} \\d$`) });
    const col = (name: string) => cells(name).map((el) => (el as HTMLInputElement).value);
    expect(col('Long window')).toEqual(['1h', '6h']);
    expect(col('Short window')).toEqual(['5m', '30m']);
    expect(col('Factor')).toEqual(['14.4', '6']);
    expect(screen.queryByRole('button', { name: /Operator/ })).toBeNull();

    await user.click(screen.getByRole('button', { name: /Preset$/ }));
    await user.click(await screen.findByRole('option', { name: 'Ticket' }));
    expect(col('Long window')).toEqual(['1d', '3d']);
    expect(col('Short window')).toEqual(['2h', '6h']);
    expect(col('Factor')).toEqual(['3', '1']);

    await user.click(screen.getByRole('button', { name: 'Add window' }));
    await user.click(screen.getByRole('button', { name: 'Add window' }));
    expect(col('Long window')).toHaveLength(4);
    expect(screen.queryByRole('button', { name: 'Add window' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Remove window 4' }));
    await user.click(screen.getByRole('button', { name: 'Remove window 3' }));
    expect(col('Long window')).toEqual(['1d', '3d']);

    const long0 = screen.getByRole('textbox', { name: 'Long window 1' });
    await user.clear(long0);
    await user.type(long0, '90s');
    expect(screen.getByText('Use a whole number of intervals')).toBeTruthy();

    server.push({
      pointer: '/condition/windows/1/factor',
      messageKey: 'rule.condition.windows.factor.range',
    });
    view.rerender(<BurnHost />);
    const tg = errorTarget('/condition/windows/1/factor', emptyDraft('demo', 'demo', ''));
    if (tg === null) throw new Error('no target');
    focusTarget(screen.getByTestId('root'), targetKey(tg));
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Factor 2' }));
  });
});

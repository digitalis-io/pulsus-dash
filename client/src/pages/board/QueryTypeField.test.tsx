/** `unit:query-type-field` (#551; T22-020): the shared Range/Instant control of the bar chart, pie, bar gauge and histogram. */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { QueryTypeField, type QueryTypeFieldProps } from './QueryTypeField';

function mount(o: Partial<QueryTypeFieldProps> = {}) {
  const onChange = vi.fn();
  const props: QueryTypeFieldProps = {
    value: undefined,
    hint: 'reduced',
    error: null,
    readOnly: false,
    lang: 'promql',
    onChange,
    ...o,
  };
  const r = render(<QueryTypeField {...props} />);
  return { onChange, user: userEvent.setup(), ...r };
}

const radio = (name: string): HTMLElement => screen.getByRole('radio', { name });

describe('unit:query-type-field', () => {
  it('Range is selected when the key is absent; Instant writes instant, Range removes it', async () => {
    const a = mount();
    expect(screen.getByRole('radiogroup', { name: 'Query type' })).toBeInTheDocument();
    expect(radio('Range')).toBeChecked();
    await a.user.click(radio('Instant'));
    expect(a.onChange).toHaveBeenLastCalledWith('instant');
    a.unmount();
    const b = mount({ value: 'instant' });
    expect(radio('Instant')).toBeChecked();
    await b.user.click(radio('Range'));
    expect(b.onChange).toHaveBeenLastCalledWith(undefined);
  });

  it('the hints: reduced and histogram, range and instant', () => {
    const cases = [
      ['reduced', undefined, 'Each series reduced over the time range'],
      [
        'reduced',
        'instant',
        'Each series’ value at the end of the time range; the reducer is not used',
      ],
      ['histogram', 'range', 'Every sample over the time range, pooled'],
      ['histogram', 'instant', 'One value per series at the end of the time range'],
    ] as const;
    for (const [hint, value, text] of cases) {
      const r = mount({ hint, value });
      expect(screen.getByText(text)).toBeInTheDocument();
      r.unmount();
    }
  });

  it('read-only disables both options; the error shows', () => {
    mount({ readOnly: true, error: 'Choose Range or Instant.' });
    expect(radio('Range')).toBeDisabled();
    expect(radio('Instant')).toBeDisabled();
    expect(screen.getByText('Choose Range or Instant.')).toBeInTheDocument();
  });
});

describe('unit:query-type-field › LogQL', () => {
  it('Instant is disabled with the LogQL hint; a saved instant is cleared by Range', async () => {
    const a = mount({ lang: 'logql' });
    expect(radio('Instant')).toBeDisabled();
    expect(radio('Range')).toBeChecked();
    await a.user.click(radio('Instant'));
    expect(a.onChange).not.toHaveBeenCalled();
    expect(
      screen.getByText('Instant is for PromQL queries; a LogQL query runs over the time range'),
    ).toBeInTheDocument();
    a.unmount();
    const b = mount({ lang: 'logql', value: 'instant' });
    expect(radio('Instant')).toBeChecked();
    expect(radio('Instant')).toBeDisabled();
    expect(radio('Range')).toBeEnabled();
    await b.user.click(radio('Range'));
    expect(b.onChange).toHaveBeenLastCalledWith(undefined);
  });
});

/**
 * `unit:table-options-query-type` (T22-020): the table editor's Query type, Range (the default, no
 * key) or Instant (`options.queryType: 'instant'`), with its hint.
 */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { VisOptions } from '../../api/types';
import { TableOptionsField } from './TableOptionsField';

function mount(options: VisOptions | undefined) {
  const onChange = vi.fn<(o: VisOptions | undefined) => void>();
  render(
    <TableOptionsField
      options={options}
      labels={['instance']}
      refs={['A']}
      columns={null}
      onFormat={() => undefined}
      thresholds={false}
      errorAt={() => null}
      readOnly={false}
      onChange={onChange}
    />,
  );
  return onChange;
}

describe('unit:table-options-query-type', () => {
  it('Instant stores the query type; Range removes it', async () => {
    const onChange = mount(undefined);
    const group = screen.getByRole('radiogroup', { name: 'Query type' });
    expect(group).toBeInTheDocument();
    expect(screen.getByText('The rows over the time range, reduced by each reducer')).toBeVisible();
    await userEvent.click(screen.getByRole('radio', { name: 'Instant' }));
    expect(onChange).toHaveBeenLastCalledWith({ queryType: 'instant' });
  });

  it('an instant table says so, and Range clears the key', async () => {
    const onChange = mount({ queryType: 'instant', frozen: 1 });
    expect(screen.getByText('One row per series at the end of the time range')).toBeVisible();
    await userEvent.click(screen.getByRole('radio', { name: 'Range' }));
    expect(onChange).toHaveBeenLastCalledWith({ frozen: 1 });
  });
});

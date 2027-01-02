/** `unit:shown-menu` (VIZ-153): what the menu says of a chart's series, by keys and to a screen reader. */
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ShownMenu, shownWords } from './ShownMenu';

afterEach(cleanup);

describe('unit:shown-menu', () => {
  it.each([
    [{ value: 'top50', n: 1412, drawn: 50 }, 'Top 50 of 1,412 by average'],
    [{ value: 'top50', n: 30, drawn: 30 }, 'All 30'],
    [{ value: 'top10', n: 412, drawn: 10, by: 'last' }, 'Top 10 of 412 by latest value'],
    [{ value: 'top10', n: 40, drawn: 20, each: true }, 'Top 10 each of 40 by average'],
    [{ value: 'top50', n: 5000, drawn: 50, atLeast: true }, 'Top 50 of at least 5,000 by average'],
    [{ value: 'top50', n: 0, drawn: 50, atLeast: true }, 'Top 50 of many by average'],
    [{ value: 'all', n: 412, drawn: 412 }, 'All 412'],
    [{ value: 'all', n: 1200, drawn: 1200 }, '500 of 1,200'],
    [{ value: 'all', n: 1200, drawn: 1200, room: Infinity }, 'All 1,200'],
    [{ value: 'range', n: 412, drawn: 0 }, 'Range of 412'],
  ] as const)('%o', (p, words) => {
    expect(shownWords(p).join(' ').trim()).toBe(words);
  });

  it('is chosen from by keys', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<ShownMenu value="all" n={412} drawn={412} title="CPU" onChange={onChange} />);
    const button = screen.getByRole('button', { name: 'Series shown in CPU: All 412' });
    button.focus();
    await user.keyboard('{Enter}');
    const items = await screen.findAllByRole('menuitemradio');
    expect(items.map((x) => x.textContent)).toEqual([
      'Top 10',
      'Top 20',
      'Top 50',
      'Top 100',
      'All',
      'Range',
    ]);
    expect(items[4]).toHaveAttribute('aria-checked', 'true');
    await user.keyboard('{ArrowDown}{Enter}');
    expect(onChange).toHaveBeenCalledWith('range');
  });

  it('a top of the query is its words, and all is what the query gives', async () => {
    const user = userEvent.setup();
    const note = 'Top 5 by mean over the range';
    render(<ShownMenu value="all" n={5} drawn={5} note={note} onChange={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: `Series shown: ${note}` }));
    expect(
      await screen.findByRole('menuitemradio', { name: 'All that the query gives' }),
    ).toHaveAttribute('aria-checked', 'true');
  });
});

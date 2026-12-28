/**
 * unit:legend-held-order (#888, T22-019): the rows of a legend keep their places while the pointer or the keyboard is in
 * it, and catch up when it leaves; another sort counts at once.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import type { SeriesRow } from '../../explore/seriesRows';
import { useHeldOrder } from './useHeldOrder';

afterEach(cleanup);
const row = (key: string, last = 0): SeriesRow => ({
  key,
  name: key,
  colourIndex: 0,
  last,
  max: last,
  mean: last,
  min: last,
});

function Legend({ keys, sort = 'a', last = 0 }: { keys: string; sort?: string; last?: number }) {
  const [rows, hold] = useHeldOrder(
    keys.split('').map((k) => row(k, last)),
    sort,
  );
  return (
    <>
      <div data-testid="legend" {...hold}>
        {rows.map((r) => (
          <button key={r.key} type="button">
            {`${r.key}${String(r.last)}`}
          </button>
        ))}
      </div>
      <button type="button">outside</button>
    </>
  );
}
const shown = (): string =>
  [...screen.getByTestId('legend').children].map((b) => b.textContent).join(' ');

describe('unit:legend-held-order', () => {
  it('under the pointer: the places stay, the values are the new ones', () => {
    const { rerender } = render(<Legend keys="abc" />);
    rerender(<Legend keys="cab" />);
    expect(shown()).toBe('c0 a0 b0');
    fireEvent.pointerEnter(screen.getByTestId('legend'));
    rerender(<Legend keys="bca" last={5} />);
    expect(shown()).toBe('c5 a5 b5');
    // One that is gone leaves, a new one comes last.
    rerender(<Legend keys="dba" last={6} />);
    expect(shown()).toBe('a6 b6 d6');
    fireEvent.pointerLeave(screen.getByTestId('legend'));
    expect(shown()).toBe('d6 b6 a6');
  });

  it('another sort counts at once, and its order is then held', () => {
    const { rerender } = render(<Legend keys="abc" />);
    fireEvent.pointerEnter(screen.getByTestId('legend'));
    rerender(<Legend keys="cba" sort="b" />);
    expect(shown()).toBe('c0 b0 a0');
    rerender(<Legend keys="abc" sort="b" />);
    expect(shown()).toBe('c0 b0 a0');
  });

  it('with the keyboard in it, from row to row, until it leaves', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Legend keys="abc" />);
    await user.tab();
    await user.tab();
    rerender(<Legend keys="cba" />);
    expect(shown()).toBe('a0 b0 c0');
    await user.tab();
    expect(shown()).toBe('a0 b0 c0');
    await user.tab();
    expect(screen.getByRole('button', { name: 'outside' })).toHaveFocus();
    expect(shown()).toBe('c0 b0 a0');
  });

  it('a focused row that goes away holds nothing', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Legend keys="abc" />);
    await user.tab();
    rerender(<Legend keys="bc" />);
    rerender(<Legend keys="cb" />);
    await waitFor(() => {
      expect(shown()).toBe('c0 b0');
    });
  });
});

// The panel's stable top-k note (#543; SRF-079 AC 2): one span per ref with a rank entry, in ref
// order, the full text in its title and accessible name; nothing without an entry.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { PanelRankNote } from './PanelRankNote';

afterEach(cleanup);

const TOP = { applied: true, op: 'topk', k: 10, grouped: false, by: 'mean' } as const;

describe('PanelRankNote', () => {
  it('one ref: the applied set, or why it ran per step', () => {
    const { rerender, container } = render(<PanelRankNote entries={[{ ref: 'A', rank: TOP }]} />);
    const note = screen.getByRole('note');
    expect(note).toHaveTextContent('Top 10 by mean over the range');
    expect(note).toHaveAttribute('data-rank-note');
    expect(note).toHaveAttribute('title', 'Top 10 by mean over the range');
    expect(note).toHaveAccessibleName('Top 10 by mean over the range');
    rerender(
      <PanelRankNote
        entries={[
          { ref: 'A', rank: { applied: false, by: 'mean', reason: 'too_many', series: 577 } },
        ]}
      />,
    );
    expect(screen.getByRole('note')).toHaveTextContent(
      'Too many series to rank over this range (577+); showing per step',
    );
    rerender(<PanelRankNote entries={[]} />);
    expect(container.querySelector('[data-rank-note]')).toBeNull();
  });

  it('two refs: both, in order, prefixed, in the title', () => {
    render(
      <PanelRankNote
        entries={[
          { ref: 'A', rank: TOP },
          { ref: 'B', rank: { applied: false, by: 'mean', reason: 'k' } },
        ]}
      />,
    );
    const text =
      'A: Top 10 by mean over the range · B: Per step: k must be a number from 1 to 1000';
    const note = screen.getByRole('note');
    expect(note).toHaveTextContent(text);
    expect(note).toHaveAttribute('title', text);
    expect(note).toHaveAccessibleName(text);
  });
});

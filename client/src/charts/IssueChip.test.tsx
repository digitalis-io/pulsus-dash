import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { IssueChip } from './IssueChip';

describe('unit:issue-chip (chip)', () => {
  it('a button naming the counts; its press focuses the worst', async () => {
    const onFocusWorst = vi.fn();
    render(
      <IssueChip counts={{ failing: 3, degraded: 1, watch: 0 }} onFocusWorst={onFocusWorst} />,
    );
    const chip = screen.getByRole('button', {
      name: /3 failing, 1 degraded\. Go to the first failing/,
    });
    expect(chip).toHaveTextContent('■ 3 failing · ◉ 1 degraded');
    await userEvent.click(chip);
    expect(onFocusWorst).toHaveBeenCalledWith('failing');
  });

  it('no counts or all zero: nothing', () => {
    const { container, rerender } = render(
      <IssueChip counts={null} onFocusWorst={() => undefined} />,
    );
    expect(container).toBeEmptyDOMElement();
    rerender(
      <IssueChip counts={{ failing: 0, degraded: 0, watch: 0 }} onFocusWorst={() => undefined} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('Show issues only is a toggle beside the chip', async () => {
    const onIssuesOnly = vi.fn();
    render(
      <IssueChip
        counts={{ failing: 1, degraded: 0, watch: 0 }}
        onFocusWorst={() => undefined}
        issuesOnly={false}
        onIssuesOnly={onIssuesOnly}
      />,
    );
    const toggle = screen.getByRole('button', { name: 'Show issues only' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(toggle);
    expect(onIssuesOnly).toHaveBeenCalledWith(true);
  });
});

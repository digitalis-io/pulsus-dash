/**
 * unit:lazy-log-stream (#752 review r3 finding 5): a log stream chunk that fails to load shows a
 * notice in the panel that keeps the board's changes and offers Retry, which imports again through
 * the shared chunk loader; it never asks for a reload.
 */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { LazyLogStream, logStreamLoader } from './LazyLogStream';
import type { LogStreamProps } from './LogStream';

afterEach(() => {
  logStreamLoader.reset();
});

describe('unit:lazy-log-stream', () => {
  it('a failed chunk: the notice and Retry, then the stream', async () => {
    let online = false;
    logStreamLoader.reset(() =>
      online
        ? Promise.resolve(() => <p>the stream</p>)
        : Promise.reject(new Error('chunk failed to load')),
    );
    const user = userEvent.setup();
    render(<LazyLogStream {...({ label: 'Log lines: Logs' } as unknown as LogStreamProps)} />);
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent('Your changes to this board are kept while this page is open');
    expect(notice.parentElement?.textContent).not.toMatch(/reload/i);
    online = true;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('the stream')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

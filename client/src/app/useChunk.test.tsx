/**
 * unit:use-chunk (#769): a view whose chunk fails to load shows `LoadFailed` in its own place, and
 * nothing throws: the page around it stays, with what the user has typed. Retry keeps the focus while
 * it loads; the view that comes then has it, or the nearest element around that can.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, type ComponentType } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { LoadFailed } from '../kit/LoadFailed';
import { chunkLoader, type ChunkLoader } from './chunkLoader';
import { useUnsaved } from '../state/unsaved';
import { useChunk } from './useChunk';

function View({ loader }: { loader: ChunkLoader<ComponentType> }) {
  const chunk = useChunk(loader);
  if (chunk.kind === 'loading') return <p>loading</p>;
  if (chunk.kind === 'failed') return <LoadFailed busy={chunk.busy} onRetry={chunk.retry} />;
  const Loaded = chunk.value;
  return <Loaded />;
}

function Page({ loader, views = 1 }: { loader: ChunkLoader<ComponentType>; views?: number }) {
  return (
    <main tabIndex={-1}>
      <input aria-label="Title" />
      {Array.from({ length: views }, (_, i) => (
        <View key={i} loader={loader} />
      ))}
    </main>
  );
}

const Plain = () => <p>the view</p>;
const offline = () => Promise.reject(new Error('offline'));

describe('unit:use-chunk', () => {
  it('a loaded chunk is there in the first render', async () => {
    const loader = chunkLoader(() => Promise.resolve<ComponentType>(Plain));
    await loader.load();
    render(<Page loader={loader} />);
    expect(screen.getByText('the view')).toBeInTheDocument();
  });

  it('a failure stays in the view: the page keeps its draft, and Retry its focus', async () => {
    const user = userEvent.setup();
    const answers: ((v: ComponentType | null) => void)[] = [];
    const loader = chunkLoader(
      () =>
        new Promise<ComponentType>((resolve, reject) => {
          answers.push((v) => {
            if (v === null) reject(new Error('offline'));
            else resolve(v);
          });
        }),
    );
    const answer = async (v: ComponentType | null): Promise<void> => {
      await waitFor(() => {
        expect(answers).toHaveLength(1);
      });
      await act(async () => {
        answers.shift()?.(v);
        await Promise.resolve();
      });
    };
    render(<Page loader={loader} />);
    await user.type(screen.getByRole('textbox', { name: 'Title' }), 'draft');
    await answer(null);
    expect(await screen.findByRole('alert')).toHaveTextContent("couldn't be loaded");
    const retry = screen.getByRole('button', { name: 'Retry' });
    retry.focus();

    await user.keyboard('{Enter}');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(retry).toHaveFocus();
    // While it loads, another press asks nothing more.
    await user.keyboard('{Enter}');
    await answer(null);
    // Said again, and the focus has not moved.
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(retry).toHaveFocus();

    await user.keyboard('{Enter}');
    await answer(Plain);
    expect(await screen.findByText('the view')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await waitFor(() => {
      expect(screen.getByRole('main')).toHaveFocus();
    });
    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('draft');
  });

  it('after a second failure it says that a reload may help, and what that loses; Retry stays', async () => {
    const user = userEvent.setup();
    let online = false;
    const loader = chunkLoader(() =>
      online ? Promise.resolve<ComponentType>(Plain) : Promise.reject(new Error('offline')),
    );
    function Draft({ dirty }: { dirty: boolean }) {
      useUnsaved(dirty);
      return <Page loader={loader} />;
    }
    const v = render(<Draft dirty={false} />);
    expect(await screen.findByRole('alert')).not.toHaveTextContent('new version');
    expect(screen.queryByRole('button', { name: 'Reload the page' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    const again = await screen.findByRole('alert');
    expect(again).toHaveTextContent('A new version may have been released');
    expect(again).not.toHaveTextContent('unsaved');
    expect(screen.getByRole('button', { name: 'Reload the page' })).toBeInTheDocument();
    v.rerender(<Draft dirty />);
    expect(screen.getByRole('alert')).toHaveTextContent('loses your unsaved changes');

    online = true;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('the view')).toBeInTheDocument();
  });

  it('a view that takes the focus keeps it', async () => {
    const user = userEvent.setup();
    function Focused() {
      const done = useRef(false);
      return (
        <button
          ref={(el) => {
            if (!done.current) el?.focus();
            done.current = true;
          }}
        >
          In the view
        </button>
      );
    }
    const importer = vi
      .fn(() => Promise.resolve<ComponentType>(Focused))
      .mockImplementationOnce(offline);
    render(<Page loader={chunkLoader(importer)} />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    retry.focus();
    await user.keyboard('{Enter}');
    const button = await screen.findByRole('button', { name: 'In the view' });
    await new Promise((r) => requestAnimationFrame(r));
    expect(button).toHaveFocus();
  });

  it('a focus elsewhere is left alone; one Retry serves every view of the chunk', async () => {
    const user = userEvent.setup();
    const importer = vi
      .fn(() => Promise.resolve<ComponentType>(Plain))
      .mockImplementationOnce(offline);
    render(<Page loader={chunkLoader(importer)} views={2} />);
    const retries = await screen.findAllByRole('button', { name: 'Retry' });
    expect(retries).toHaveLength(2);
    const title = screen.getByRole('textbox', { name: 'Title' });
    await user.click(retries[0] as HTMLElement);
    title.focus();
    expect(await screen.findAllByText('the view')).toHaveLength(2);
    await new Promise((r) => requestAnimationFrame(r));
    expect(title).toHaveFocus();
    expect(importer).toHaveBeenCalledTimes(2);
  });

  it('a failed preload is not the view: it asks again as it opens', async () => {
    const importer = vi
      .fn(() => Promise.resolve<ComponentType>(Plain))
      .mockImplementationOnce(offline);
    const loader = chunkLoader(importer);
    await loader.load().catch(() => undefined);
    render(<Page loader={loader} />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(await screen.findByText('the view')).toBeInTheDocument();
  });
});

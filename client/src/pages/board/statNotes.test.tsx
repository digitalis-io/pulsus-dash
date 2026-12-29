/**
 * `unit:stat-notes` (#423, T22-004): what a panel of tiles says besides them takes one line under them where there is
 * room, and in a small panel none: the header has a sign for it, whose popover has the texts.
 */
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EMPTY_COVERAGE, type Coverage } from '../../data/frames';
import { installResizeObserver, resizeAll } from '../../test/fakeResizeObserver';
import { StatNote, StatNoteContext, useStatNote, StatNotes, useSmallStack } from './statNotes';

const CUT: Coverage = { ...EMPTY_COVERAGE, total: 500, drawn: 400, keptMin: true, keptMax: true };
let box = { w: 0, h: 0 };
let undo: (() => void)[] = [];

beforeEach(() => {
  installResizeObserver();
  for (const [name, of] of [
    ['clientWidth', () => box.w],
    ['clientHeight', () => box.h],
  ] as const) {
    const was = Object.getOwnPropertyDescriptor(HTMLElement.prototype, name);
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: of });
    undo.push(() => {
      if (was === undefined) Reflect.deleteProperty(HTMLElement.prototype, name);
      else Object.defineProperty(HTMLElement.prototype, name, was);
    });
  }
});
afterEach(() => {
  for (const u of undo) u();
  undo = [];
});

function Stack({ coverage, failed }: { coverage: Coverage; failed: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const small = useSmallStack(ref);
  return (
    <div ref={ref}>
      <StatNotes coverage={coverage} baselineFailed={failed} small={small} />
    </div>
  );
}
function Panel({
  coverage = CUT,
  failed = false,
  badge = true,
}: {
  coverage?: Coverage;
  failed?: boolean;
  badge?: boolean;
}) {
  const store = useStatNote(badge);
  return (
    <StatNoteContext.Provider value={store}>
      <header>
        <StatNote store={store} title="Status" />
      </header>
      <Stack coverage={coverage} failed={failed} />
    </StatNoteContext.Provider>
  );
}
const TEXT = 'showing 400 of 500; kept min, max';

describe('unit:stat-notes', () => {
  it('a panel with room has them in a line under its tiles', () => {
    box = { w: 600, h: 300 };
    render(<Panel failed />);
    expect(document.querySelector('[data-stat-footer]')).toHaveTextContent(TEXT);
    expect(document.querySelector('[data-stat-footer]')).toHaveTextContent('Baseline unavailable');
    expect(screen.queryByRole('button', { name: /Notes/ })).toBeNull();
  });

  it('a small one has a sign in its header, and nothing under its tiles', async () => {
    box = { w: 195, h: 57 };
    render(<Panel failed />);
    expect(document.querySelector('[data-stat-footer]')).toBeNull();
    const sign = screen.getByRole('button', { name: 'Notes on Status' });
    await userEvent.click(sign);
    const dialog = screen.getByRole('dialog', { name: 'Notes on Status' });
    expect(dialog).toHaveTextContent(TEXT);
    expect(dialog).toHaveTextContent('Baseline unavailable');
  });

  it('follows its size', () => {
    box = { w: 600, h: 300 };
    render(<Panel />);
    box = { w: 600, h: 60 };
    act(() => {
      resizeAll(600, 60);
    });
    expect(document.querySelector('[data-stat-footer]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Notes on Status' })).toBeInTheDocument();
  });

  it('says nothing where there is nothing to say', () => {
    box = { w: 195, h: 57 };
    render(<Panel coverage={{ ...EMPTY_COVERAGE, total: 102, drawn: 102 }} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  const warned = (text: string) => ({ truncated: false, warnings: [text], infos: [] });

  it('the warnings of the comparison can be read in full', async () => {
    box = { w: 195, h: 57 };
    render(<Panel coverage={{ ...CUT, baseline: warned('store b answered late') }} />);
    await userEvent.click(screen.getByRole('button', { name: 'Notes on Status' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('store b answered late');
  });

  it('a cut or warned query is said by the header’s badge, and by the sign where there is none', async () => {
    box = { w: 195, h: 57 };
    const coverage = {
      ...EMPTY_COVERAGE,
      query: { ...warned('store a answered late'), truncated: true },
    };
    const { unmount } = render(<Panel coverage={coverage} />);
    expect(screen.queryByRole('button')).toBeNull();
    unmount();
    render(<Panel coverage={coverage} badge={false} />);
    await userEvent.click(screen.getByRole('button', { name: 'Notes on Status' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('truncated');
    expect(screen.getByRole('dialog')).toHaveTextContent('store a answered late');
  });

  it('without a header to say it, the line stays', () => {
    box = { w: 195, h: 57 };
    render(<Stack coverage={CUT} failed={false} />);
    expect(document.querySelector('[data-stat-footer]')).toHaveTextContent(TEXT);
  });
});

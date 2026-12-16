// unit:log-stream-filter (#288): the Filter lines field narrows the loaded lines client-side.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSynthLogApi } from '../dev/logSynth';
import { TimeZoneContext } from '../state/timeZone';
import { createRef } from 'react';
import { installLayout } from '../test/fakeLayout';
import { logPos } from '../test/logScroll';
import { size } from '../styles/tokens';
import { ANNOUNCE_GAP_MS } from '../widgets/lists/announce';
import { LogPager, type LogPagerInput } from './logPager';
import { LogStream, type LogStreamHandle, type LogStreamProps } from './LogStream';

const ROW = size['log-row'];

const input: LogPagerInput = {
  tenant: 'demo',
  query: '{app="x"}',
  fromMs: 1767225600000,
  toMs: 1767229200000,
  widthPx: 800,
  direction: 'backward',
};

let restore: () => void = () => undefined;
beforeEach(() => {
  restore = installLayout({ width: 800, height: 400 });
});
afterEach(() => {
  restore();
  vi.useRealTimers();
});

async function synthPager(pages: number, total: number) {
  const synth = createSynthLogApi({ total });
  const pager = new LogPager(synth, input);
  await pager.start();
  for (let i = 1; i < pages; i += 1) await pager.loadTail();
  return { synth, pager };
}

const handle = createRef<LogStreamHandle>();

function mount(pager: LogPager, p: Partial<LogStreamProps> = {}) {
  const props: LogStreamProps = {
    pager,
    label: 'Log lines',
    wrap: false,
    onWrapChange: vi.fn(),
    onDirectionChange: vi.fn(),
    onRerun: vi.fn(),
    ref: handle,
    ...p,
  };
  render(
    <TimeZoneContext.Provider value="UTC">
      <LogStream {...props} />
    </TimeZoneContext.Provider>,
  );
  return props;
}

const field = (): HTMLInputElement =>
  screen.getByRole<HTMLInputElement>('searchbox', {
    name: 'Filter lines',
  });
const filtered = (): HTMLElement | null => document.querySelector('[data-log-filtered]');
const filteredLines = (): string[] =>
  [...(filtered()?.querySelectorAll<HTMLElement>('[data-log-row] [data-log-line]') ?? [])].map(
    (el) => el.textContent,
  );
const mainScroller = (): HTMLElement => {
  const el = document.querySelector<HTMLElement>('[data-log-scroller=""]');
  if (el === null) throw new Error('no scroller');
  return el;
};
const count = (): string | null | undefined =>
  document.querySelector('[data-log-filter-count]')?.textContent;
const live = (): string | null | undefined =>
  document.querySelector('[data-log-filter-live]')?.textContent;

function type(text: string): void {
  fireEvent.change(field(), { target: { value: text } });
}

describe('unit:log-stream-filter', () => {
  it('LF1 typing narrows the loaded lines; the count shows matches of loaded', async () => {
    const { pager } = await synthPager(1, 1000);
    mount(pager);
    expect(filtered()).toBeNull();
    type('LINE 12');
    await waitFor(() => {
      expect(count()).toBe('11 of 1,000');
    });
    const lines = filteredLines();
    expect(lines.length).toBe(11);
    for (const l of lines) expect(l.toLowerCase()).toContain('line 12');
    // The unfiltered list stays mounted, hidden and out of the tab order.
    expect(mainScroller()).toHaveAttribute('inert');
    expect(within(filtered() ?? document.body).getAllByRole('listitem')[0]).toHaveAttribute(
      'aria-posinset',
      '1',
    );
  });

  it('LF2 the clear button restores every line and the reading position', async () => {
    const { pager } = await synthPager(1, 1000);
    mount(pager);
    await act(async () => {
      handle.current?.scrollBy(100 * ROW);
      await new Promise((r) => setTimeout(r, 0));
    });
    type('line 4');
    await waitFor(() => {
      expect(count()).toBe('111 of 1,000');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }));
    expect(field().value).toBe('');
    expect(filtered()).toBeNull();
    expect(count()).toBeUndefined();
    expect(mainScroller()).not.toHaveAttribute('inert');
    expect(logPos(mainScroller())).toEqual({ index: 100, offset: 0 });
  });

  it('LF3 Escape clears a non-empty field and keeps focus in it', async () => {
    const { pager } = await synthPager(1, 1000);
    mount(pager);
    field().focus();
    type('line 7');
    await waitFor(() => {
      expect(filtered()).not.toBeNull();
    });
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(field().value).toBe('');
    expect(filtered()).toBeNull();
    expect(document.activeElement).toBe(field());
  });

  it('LF4 the match count is announced politely once the scan is done', async () => {
    const { pager } = await synthPager(1, 1000);
    mount(pager);
    const region = document.querySelector('[data-log-filter-live]');
    expect(region).toHaveAttribute('aria-live', 'polite');
    type('line 12');
    await waitFor(() => {
      expect(live()).toBe('11 of 1,000 loaded lines match');
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, ANNOUNCE_GAP_MS + 50));
    });
    type('zzz');
    await waitFor(() => {
      expect(live()).toBe('No loaded lines match');
    });
    expect(filtered()?.textContent).toContain('No loaded lines match “zzz”');
  }, 10_000);

  it('LF5 Load more lines in the filtered list loads the next page and scans it', async () => {
    const { synth, pager } = await synthPager(1, 3000);
    // A board panel's prefetch: the list itself loads nothing more at its top.
    mount(pager, { prefetchRows: 50 });
    type('line 10');
    await waitFor(() => {
      expect(count()).toBe('11 of 1,000');
    });
    const before = synth.calls.length;
    fireEvent.click(
      within(filtered() ?? document.body).getByRole('button', { name: 'Load more lines' }),
    );
    await waitFor(() => {
      expect(count()).toBe('111 of 2,000');
    });
    expect(synth.calls.length).toBe(before + 1);
  });

  it('LF6 a filtered row inspects its own line', async () => {
    const { pager } = await synthPager(1, 1000);
    const onInspect = vi.fn();
    mount(pager, { onInspect });
    type('line 999 ');
    await waitFor(() => {
      expect(filteredLines()).toHaveLength(1);
    });
    const row = filtered()?.querySelector<HTMLElement>('[data-log-row]');
    if (row === null || row === undefined) throw new Error('no row');
    fireEvent.click(row);
    expect(onInspect).toHaveBeenCalledTimes(1);
    const target = onInspect.mock.calls[0]?.[0] as { line: string };
    expect(target.line.startsWith('synth line 999 ')).toBe(true);
  });
});

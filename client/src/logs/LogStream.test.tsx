// unit:log-stream (plan #66 Part B §5.3): LogStream in jsdom.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRef, type RefObject } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/types';
import { LOG_LEVELS } from '../data/logFrame';
import { createSynthLogApi } from '../dev/logSynth';
import { TimeZoneContext } from '../state/timeZone';
import { installLayout } from '../test/fakeLayout';
import { installResizeObserver, resizeOf } from '../test/fakeResizeObserver';
import { logFrame, pageRows, seriesResult, streamInfo, streamsResult } from '../test/logFrames';
import { SelectionContext } from '../inspector/host';
import type { Selection } from '../inspector/types';
import { scriptedLogsApi } from '../test/scriptedLogsApi';
import { size } from '../styles/tokens';
import { RowEstimates } from './estimates';
import { LogPager, type LogPagerInput } from './logPager';
import { LogStream, type LogStreamHandle, type LogStreamProps } from './LogStream';

/** One unwrapped row (`size.log-row`). */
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
});

type Props = Partial<Omit<LogStreamProps, 'pager'>> & { pager: LogPager };

function stream(p: Props) {
  const props: LogStreamProps = {
    label: 'Log lines',
    wrap: false,
    onWrapChange: vi.fn(),
    onDirectionChange: vi.fn(),
    onRerun: vi.fn(),
    ...p,
  };
  return {
    props,
    ui: (
      <TimeZoneContext.Provider value="UTC">
        <LogStream {...props} />
      </TimeZoneContext.Provider>
    ),
  };
}

/** The last mounted stream's handle (`mount` attaches one unless the test passes its own). */
let handle: RefObject<LogStreamHandle | null> = createRef<LogStreamHandle>();

function mount(p: Props) {
  if (p.ref === undefined) {
    handle = createRef<LogStreamHandle>();
    p = { ...p, ref: handle };
  } else if (typeof p.ref === 'object' && p.ref !== null) {
    handle = p.ref;
  }
  const s = stream(p);
  const r = render(s.ui);
  return {
    ...r,
    props: s.props,
    rerenderWith: (q: Partial<Props>) => {
      r.rerender(stream({ ...s.props, ...q }).ui);
    },
  };
}

const scroller = (): HTMLElement => {
  const el = document.querySelector<HTMLElement>('[data-log-scroller]');
  if (el === null) throw new Error('no scroller');
  return el;
};
const items = (): HTMLElement[] => within(screen.getByRole('list')).queryAllByRole('listitem');
const rowOf = (posinset: number): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[aria-posinset="${String(posinset)}"]`);

/** A synth pager with `pages` pages of 1 000 loaded (latency 0). */
async function synthPager(pages: number, total = 20_000) {
  const synth = createSynthLogApi({ total });
  const pager = new LogPager(synth, input);
  await pager.start();
  for (let i = 1; i < pages; i += 1) await pager.loadTail();
  return { synth, pager };
}

/** Moves the list to `top` px from its first row (clamped at its end), as a scrollbar drag. */
async function scrollTo(top: number) {
  await act(async () => {
    handle.current?.scrollBy(-1e12);
    handle.current?.scrollBy(top);
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('unit:log-stream', () => {
  it('L1 gutter, timestamp and line', async () => {
    const api = scriptedLogsApi();
    const pager = new LogPager(api, input);
    void pager.start();
    const { container } = mount({ pager });
    await act(() =>
      api.resolve(
        0,
        streamsResult(
          logFrame([{ ts: 1767229100000000300n, level: 'error', line: '<script>x</script>' }]),
          null,
        ),
      ),
    );
    const row = rowOf(1);
    if (row === null) throw new Error('no row');
    const glyph = within(row).getByText('ERR');
    expect(glyph).toHaveAttribute('aria-hidden', 'true');
    expect(within(row).getByText('Error')).toBeInTheDocument();
    expect(within(row).getByText('2026-01-01 00:58:20.000')).toBeInTheDocument();
    expect(row.querySelector('[data-log-line]')?.textContent).toBe('<script>x</script>');
    expect(container.querySelector('script')).toBeNull();
  });

  it('L2 one row per level: glyph, data-level and name', async () => {
    const api = scriptedLogsApi();
    const pager = new LogPager(api, input);
    void pager.start();
    mount({ pager });
    const levels = [...LOG_LEVELS].reverse();
    await act(() =>
      api.resolve(
        0,
        streamsResult(
          logFrame(
            levels.map((level, i) => ({
              ts: 1767229100000000000n - BigInt(i),
              level,
              line: level,
            })),
          ),
          null,
        ),
      ),
    );
    const rows = levels.map((_, i) => rowOf(i + 1));
    const glyphs = rows.map((r) => r?.querySelector('[data-log-glyph]')?.textContent);
    expect(glyphs).toEqual(['CRT', 'ERR', 'WRN', 'INF', 'DBG', 'TRC', 'UNK']);
    expect(new Set(glyphs).size).toBe(7);
    expect(rows.map((r) => r?.dataset['level'])).toEqual(levels);
    const names = ['Critical', 'Error', 'Warning', 'Info', 'Debug', 'Trace', 'Unknown level'];
    rows.forEach((r, i) => {
      expect(r?.textContent).toContain(names[i]);
    });
  });

  it('L3 wrap control', async () => {
    const { pager } = await synthPager(1);
    const { props, rerenderWith } = mount({ pager });
    const root = document.querySelector('[data-wrap]');
    expect(root).toHaveAttribute('data-wrap', 'false');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Wrap lines' }));
    expect(props.onWrapChange).toHaveBeenCalledTimes(1);
    expect(props.onWrapChange).toHaveBeenCalledWith(true);
    rerenderWith({ wrap: true });
    expect(document.querySelector('[data-wrap]')).toHaveAttribute('data-wrap', 'true');
  });

  it('L4 order control', async () => {
    const { pager } = await synthPager(1);
    const { props } = mount({ pager });
    const group = screen.getByRole('radiogroup', { name: 'Order' });
    expect(within(group).getByRole('radio', { name: 'Newest first' })).toBeChecked();
    fireEvent.click(within(group).getByRole('radio', { name: 'Oldest first' }));
    expect(props.onDirectionChange).toHaveBeenCalledTimes(1);
    expect(props.onDirectionChange).toHaveBeenCalledWith('forward');
  });

  it('L4b on a phone the order and Wrap lines are in Display, which comes before the filter', async () => {
    const { pager } = await synthPager(1);
    const { props } = mount({ pager, compact: true });
    expect(screen.queryByRole('radiogroup', { name: 'Order' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Wrap lines' })).toBeNull();
    const display = screen.getByRole('button', { name: 'Display' });
    const filter = screen.getByRole('searchbox', { name: 'Filter lines' });
    expect(display.compareDocumentPosition(filter)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    fireEvent.click(display);
    expect(await screen.findByRole('menuitemradio', { name: 'Newest first' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Wrap lines' }));
    expect(props.onWrapChange).toHaveBeenCalledExactlyOnceWith(true);
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Oldest first' }));
    expect(props.onDirectionChange).toHaveBeenCalledExactlyOnceWith('forward');
  });

  it('L4c on a phone a row is the short time over its text, cut to two rows unless it wraps', async () => {
    const { pager } = await synthPager(1);
    const { rerenderWith } = mount({ pager, compact: true });
    const root = () => document.querySelector('[data-log-stream]');
    expect(root()).toHaveAttribute('data-compact', 'cut');
    const row = () => document.querySelector('[data-log-row]');
    expect(row()?.textContent).toMatch(/\d\d:\d\d:\d\d(?!\.)/);
    expect(row()?.textContent).not.toMatch(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}/);
    // Its height isn't known before: it is measured.
    expect(row()).toHaveAttribute('data-log-measure');
    rerenderWith({ wrap: true });
    expect(root()).toHaveAttribute('data-compact', 'whole');
  });

  it('L5 virtualised: at most 42 rows of 10 000 mounted', async () => {
    const { pager } = await synthPager(10);
    mount({ pager });
    await waitFor(() => {
      expect(rowOf(1)).not.toBeNull();
    });
    expect(items().length).toBeLessThanOrEqual(42);
    expect(items()[0]).toHaveAttribute('aria-posinset', '1');
  });

  it('L6 prefetch near the end', async () => {
    const { synth, pager } = await synthPager(10);
    mount({ pager });
    const before = synth.calls.length;
    await scrollTo(10_000 * ROW);
    await waitFor(() => {
      expect(synth.calls.length).toBeGreaterThan(before);
    });
    expect(synth.calls[before]?.cursor).toBe(pager.buffer.cursorOf(10));
  });

  it('L7 tail sentinels', async () => {
    const api = scriptedLogsApi();
    const pager = new LogPager(api, input);
    void pager.start();
    mount({ pager });
    await act(() => api.resolve(0, streamsResult(logFrame(pageRows(0, 3)), 'c1')));
    expect(await screen.findByText('Loading more lines…')).toBeInTheDocument();
    expect(api.calls[1]?.req.cursor).toBe('c1');
    await act(() => api.reject(1, new ApiError('timeout', 'timed out')));
    expect(await screen.findByText('Could not load log lines.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(api.calls).toHaveLength(3);
    expect(api.calls[2]?.req.cursor).toBe('c1');
    await act(() => api.resolve(2, streamsResult(logFrame(pageRows(1, 2)), null)));
    expect(await screen.findByText('End of results')).toBeInTheDocument();
  });

  it('L7 tail drift', async () => {
    // Page 1 is evicted at the tail by the head re-fetch, then answers other lines.
    const api = scriptedLogsApi();
    const pager = new LogPager(api, input, { entries: 2 });
    void pager.start();
    await api.resolve(0, streamsResult(logFrame(pageRows(0, 2)), 'k1'));
    void pager.loadTail();
    await api.resolve(1, streamsResult(logFrame(pageRows(1, 2)), 'k2'));
    void pager.loadHead();
    await api.resolve(2, streamsResult(logFrame(pageRows(0, 2)), 'k1'));
    expect(pager.buffer.tailPage).toBe(1);
    void pager.loadTail();
    await api.resolve(3, streamsResult(logFrame(pageRows(1, 2, (i) => `x${String(i)}`)), 'k2'));
    expect(pager.getState().tail.status).toBe('drift');
    const { props } = mount({ pager });
    expect(screen.getByText('These lines changed since they were loaded.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Run again' }));
    expect(props.onRerun).toHaveBeenCalledTimes(1);
  });

  it('L8 head re-fetch', async () => {
    const api = scriptedLogsApi();
    const pager = new LogPager(api, input, { entries: 1000 });
    const ref = createRef<LogStreamHandle>();
    void pager.start();
    mount({ pager, ref });
    const page = (k: number) => streamsResult(logFrame(pageRows(k, 1000)), `c${String(k + 1)}`);
    await act(() => api.resolve(0, page(0)));
    await waitFor(() => {
      expect(api.calls).toHaveLength(2);
    });
    await act(() => api.resolve(1, page(1)));
    await waitFor(() => {
      expect(api.calls).toHaveLength(3);
    });
    // To the bottom of page 1, then page 2 lands: page 0 is evicted.
    await scrollTo(2000 * ROW - 400);
    await act(() => api.resolve(2, page(2)));
    await waitFor(() => {
      expect(pager.buffer.firstOrd).toBe(1000);
    });
    const noCursor = () => api.calls.filter((c) => c.req.cursor === undefined).length;
    expect(noCursor()).toBe(1);
    act(() => {
      ref.current?.scrollToOrd(1000);
    });
    await act(() => new Promise((r) => setTimeout(r, 0)));
    await waitFor(() => {
      expect(noCursor()).toBe(2);
    });
    expect(await screen.findByText('Loading earlier lines…')).toBeInTheDocument();
    const head = api.calls.findLastIndex((c) => c.req.cursor === undefined);
    await act(() => api.reject(head, new ApiError('timeout', 'timed out')));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(noCursor()).toBe(3);
  });

  it('L9 list name, aria-posinset and aria-setsize', async () => {
    const api = scriptedLogsApi();
    const pager = new LogPager(api, input);
    void pager.start();
    mount({ pager });
    await act(() => api.resolve(0, streamsResult(logFrame(pageRows(0, 3)), 'c1')));
    expect(screen.getByRole('list', { name: 'Log lines' })).toBeInTheDocument();
    expect(rowOf(3)).toHaveAttribute('aria-setsize', '-1');
    await waitFor(() => {
      expect(api.calls).toHaveLength(2);
    });
    await act(() => api.resolve(1, streamsResult(logFrame([]), null)));
    expect(rowOf(3)).toHaveAttribute('aria-setsize', '3');
  });

  it('L10 phases', async () => {
    const pending = scriptedLogsApi();
    const p1 = new LogPager(pending, input);
    void p1.start();
    const a = mount({ pager: p1 });
    expect(screen.getByText('Loading log lines…')).toBeInTheDocument();
    await act(() => pending.reject(0, new ApiError('queryInvalid', 'bad')));
    expect(screen.getByText('Could not load log lines.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    a.unmount();

    const empty = scriptedLogsApi();
    const p2 = new LogPager(empty, input);
    void p2.start();
    const b = mount({ pager: p2 });
    await act(() => empty.resolve(0, streamsResult(logFrame([]), null)));
    expect(screen.getByText('No data')).toBeInTheDocument();
    expect(screen.getByText('No log lines in this time range')).toBeInTheDocument();
    // In the middle of the list, not as its row, and no live region (#888).
    expect(document.querySelector('[data-log-rows] [data-no-data]')).toBeNull();
    expect(
      document.querySelector('[data-no-data]')?.closest('[role=status], [aria-live]'),
    ).toBeNull();
    b.unmount();

    const metric = scriptedLogsApi();
    const p3 = new LogPager(metric, input);
    void p3.start();
    const c = mount({ pager: p3 });
    await act(() => metric.resolve(0, seriesResult()));
    expect(c.container).toBeEmptyDOMElement();
  });

  it('L11 handle', async () => {
    const { pager } = await synthPager(10);
    const ref = createRef<LogStreamHandle>();
    mount({ pager, ref });
    act(() => {
      ref.current?.scrollToOrd(5000);
    });
    await act(() => new Promise((r) => setTimeout(r, 0)));
    await waitFor(() => {
      expect(rowOf(5001)).not.toBeNull();
    });
  });

  // Plan revision (code review r1 #2): each end's prefetch follows the reader's direction.
  it('L12 a scrollbar drag back to an evicted head re-fetches it', async () => {
    const api = scriptedLogsApi();
    const pager = new LogPager(api, input, { entries: 1000 });
    void pager.start();
    mount({ pager });
    const page = (k: number) => streamsResult(logFrame(pageRows(k, 1000)), `c${String(k + 1)}`);
    await act(() => api.resolve(0, page(0)));
    await waitFor(() => {
      expect(api.calls).toHaveLength(2);
    });
    await act(() => api.resolve(1, page(1)));
    await waitFor(() => {
      expect(api.calls).toHaveLength(3);
    });
    await scrollTo(2000 * ROW - 400);
    await act(() => api.resolve(2, page(2)));
    await waitFor(() => {
      expect(pager.buffer.firstOrd).toBe(1000);
    });
    const noCursor = () => api.calls.filter((c) => c.req.cursor === undefined).length;
    expect(noCursor()).toBe(1);
    // A drag of the scrollbar thumb: scroll events only, no wheel, key or touch input.
    await act(() => new Promise((r) => setTimeout(r, 200)));
    await scrollTo(0);
    await act(() => new Promise((r) => setTimeout(r, 200)));
    await scrollTo(0);
    await waitFor(() => {
      expect(noCursor()).toBe(2);
    });
  });

  it('L13 a wheel at the head edge with no scroll event loads the evicted head', async () => {
    const synth = createSynthLogApi({ total: 20_000 });
    const pager = new LogPager(synth, input, { entries: 1000 });
    await pager.start();
    await pager.loadTail();
    expect(pager.buffer.firstOrd).toBe(1000);
    mount({ pager });
    await act(() => new Promise((r) => setTimeout(r, 300)));
    const heads = () => synth.calls.filter((c) => c.cursor === undefined).length;
    expect(heads()).toBe(1);
    // The list is at its top: the wheel moves nothing and fires no scroll event.
    await act(async () => {
      fireEvent.wheel(scroller(), { deltaY: -100 });
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitFor(() => {
      expect(heads()).toBe(2);
    });
  });

  it.each([1000, 3000, 6000])(
    'L14 no opposing-end load loop with a %i-entry cap',
    async (cap) => {
      const synth = createSynthLogApi({ total: 50_000 });
      const pager = new LogPager(synth, input, { entries: cap });
      await pager.start();
      while (pager.buffer.length + 1000 <= cap) await pager.loadTail();
      mount({ pager });
      const settle = () => act(() => new Promise((r) => setTimeout(r, 400)));
      const steady = async (what: string) => {
        await settle();
        const before = synth.calls.length;
        await settle();
        expect(synth.calls.length, what).toBe(before);
      };
      // Down to the end of the held rows, then back to the top, by drag (scroll events).
      for (let i = 0; i < 3; i += 1) {
        await scrollTo(1e9);
        await settle();
      }
      await steady('after the drag down');
      for (let i = 0; i < 3; i += 1) {
        await scrollTo(0);
        await settle();
      }
      await steady('after the drag up');
    },
    20_000,
  );

  // Code review r2 #2: wrapped-row estimates are pruned to the held rows.
  it('L16 with wrap, the estimate cache stays bounded while paging through evictions', async () => {
    const set = vi.spyOn(RowEstimates.prototype, 'set');
    try {
      const cap = 2000;
      const synth = createSynthLogApi({ total: 50_000 });
      const pager = new LogPager(synth, input, { entries: cap });
      await pager.start();
      await pager.loadTail();
      // Issue #144: the component's timers (the synth delay, the scroll-reset debounce, the
      // wrapped restore frames) run on fake time, so every run takes the same path. The shared
      // `scrollTo()` waits on a timer that fake time never fires, so the scroll is inline here.
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
      });
      mount({ pager, wrap: true });
      const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
      const settle = () => advance(300);
      await settle();
      for (let i = 0; i < 40 && pager.buffer.firstOrd < 8000; i += 1) {
        act(() => {
          handle.current?.scrollBy(1e9);
        });
        await advance(0);
        await settle();
      }
      expect(pager.buffer.firstOrd).toBeGreaterThanOrEqual(8000);
      const cache = set.mock.contexts.at(-1);
      if (!(cache instanceof RowEstimates)) throw new Error('no estimate cache');
      // The held rows: never every row ever visited.
      expect(cache.size).toBeLessThanOrEqual(2 * cap);
    } finally {
      vi.useRealTimers();
      set.mockRestore();
    }
  }, 20_000);
});

describe('unit:log-stream (#379: the list owns its position)', () => {
  /** A row's top in the viewport: its CSSOM `top` plus the layer's `translateY`. */
  function screenTop(ord: number): number {
    const el = document.querySelector<HTMLElement>(`[data-log-row][data-ord="${String(ord)}"]`);
    const layer = document.querySelector<HTMLElement>('[data-log-layer]');
    const ty = Number(
      /translateY\((-?[\d.e+-]+)px\)/.exec(layer?.style.transform ?? '')?.[1] ?? NaN,
    );
    return parseFloat(el?.style.top ?? 'NaN') + ty;
  }
  const rowEl = (ord: number): HTMLElement => {
    const el = document.querySelector<HTMLElement>(`[data-log-row][data-ord="${String(ord)}"]`);
    if (el === null) throw new Error(`no row ${String(ord)}`);
    return el;
  };

  it('no slice: no scrollTop write on the list; 300 000 matches are all listed', async () => {
    const { pager } = await synthPager(300, 300_000);
    const set = vi.spyOn(Element.prototype, 'scrollTop', 'set');
    const writes = (): number =>
      set.mock.contexts.filter((c) => c instanceof Element && c.hasAttribute('data-log-scroller'))
        .length;
    try {
      const ref = createRef<LogStreamHandle>();
      const { rerenderWith } = mount({ pager, ref });
      await waitFor(() => {
        expect(rowOf(1)).not.toBeNull();
      });
      fireEvent.wheel(scroller(), { deltaY: 300 });
      fireEvent.keyDown(scroller(), { key: 'PageDown' });
      fireEvent.keyDown(scroller(), { key: 'End' });
      await act(() => new Promise((r) => setTimeout(r, 300)));
      act(() => {
        ref.current?.scrollToOrd(250_000);
      });
      await waitFor(() => {
        expect(rowOf(250_001)).not.toBeNull();
      });
      rerenderWith({ wrap: true });
      await act(() => new Promise((r) => setTimeout(r, 100)));
      rerenderWith({ wrap: false });
      fireEvent.change(screen.getByRole('searchbox', { name: 'Filter lines' }), {
        target: { value: 'synth' },
      });
      await waitFor(
        () => {
          expect(document.querySelector('[data-log-filter-count]')?.textContent).toBe(
            '300,000 of 300,000',
          );
        },
        { timeout: 60_000 },
      );
      act(() => {
        ref.current?.scrollToIndex(299_999);
      });
      await waitFor(() => {
        expect(rowOf(300_000)).not.toBeNull();
      });
      // The footer: no cap note (DERIVED_ROWS is 10⁶).
      expect(document.querySelector('[data-log-derived-footer]')?.textContent ?? '').not.toMatch(
        /Showing the first/,
      );
      expect(document.querySelector('[data-log-derived-footer]')).not.toBeNull();
      expect(writes()).toBe(0);
    } finally {
      set.mockRestore();
      pager.dispose();
    }
  }, 120_000);

  it('anchoring and eviction: measured rows above the top move nothing; the top row survives eviction', async () => {
    installResizeObserver();
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    try {
      const { pager } = await synthPager(3);
      const ref = createRef<LogStreamHandle>();
      mount({ pager, ref, wrap: true });
      act(() => {
        ref.current?.scrollToOrd(500);
      });
      const frame = (): void => {
        act(() => {
          vi.advanceTimersByTime(16);
        });
      };
      // Every mounted row measures 48 px, then row 495 (above the top) 96 px.
      for (const el of document.querySelectorAll('[data-log-row]')) resizeOf(el, 800, 48);
      frame();
      const top500 = screenTop(500);
      expect(top500).toBe(0);
      resizeOf(rowEl(495), 800, 96);
      frame();
      expect(screenTop(500)).toBe(top500);
      expect(ref.current?.position()).toMatchObject({ ord: 500, offset: 0 });
      // Row 505 (below the top) grows by 48 px: row 506 moves down by 48 px.
      const top506 = screenTop(506);
      resizeOf(rowEl(505), 800, 96);
      frame();
      expect(screenTop(506)).toBe(top506 + 48);
      // Window unchanged, row 502 grows: every later row stacks on its measured height.
      resizeOf(rowEl(502), 800, 144);
      frame();
      const mounted = [...document.querySelectorAll<HTMLElement>('[data-log-row]')]
        .map((el) => Number(el.dataset['ord']))
        .filter((o) => o >= 502)
        .sort((a, b) => a - b);
      const heightOf = (o: number): number => (o === 502 ? 144 : o === 505 ? 96 : 48);
      for (const o of mounted.slice(1)) {
        expect(screenTop(o), `row ${String(o)}`).toBe(screenTop(o - 1) + heightOf(o - 1));
      }
    } finally {
      vi.useRealTimers();
    }

    // Eviction: cap 3 000, the top at ordinal 2 500 + 7 px; a tail page evicts 1 000 rows.
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    try {
      cleanup();
      const synth = createSynthLogApi({ total: 50_000 });
      const pager = new LogPager(synth, input, { entries: 3_000 });
      await pager.start();
      await pager.loadTail();
      await pager.loadTail();
      const ref = createRef<LogStreamHandle>();
      mount({ pager, ref, prefetchRows: 0 });
      act(() => {
        ref.current?.scrollToOrd(2_500);
        ref.current?.scrollBy(7);
      });
      const at = ref.current?.position();
      expect(at).toMatchObject({ ord: 2_500, offset: 7 });
      await act(() => pager.loadTail());
      expect(pager.buffer.firstOrd).toBe(1_000);
      // 1 000 rows went before the top, and the head sentinel came in above them.
      expect(ref.current?.position()).toEqual({
        index: (at?.index ?? 0) - 1_000 + 1,
        offset: 7,
        ord: 2_500,
      });
      // A momentum running towards the end carries on past the old end when a tail page lands.
      act(() => {
        ref.current?.scrollBy(1_000_000);
        ref.current?.scrollBy(-200);
      });
      const oldEnd = pager.buffer.endOrd;
      const sc = scroller();
      const touch = (type: string, y: number): void => {
        act(() => {
          sc.dispatchEvent(
            new PointerEvent(type, {
              clientY: y,
              pointerId: 3,
              pointerType: 'touch',
              isPrimary: true,
              buttons: type === 'pointerup' ? 0 : 1,
              bubbles: true,
            }),
          );
        });
      };
      touch('pointerdown', 400);
      for (let k = 1; k <= 5; k += 1) {
        act(() => {
          vi.advanceTimersByTime(10);
        });
        touch('pointermove', 400 - 20 * k);
      }
      touch('pointerup', 300);
      await act(() => pager.loadTail());
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(ref.current?.position().ord ?? 0).toBeGreaterThan(oldEnd - 10);
      pager.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('unit:log-stream (#379 review r1: measured heights stay bounded)', () => {
  it('paging with eviction under wrap keeps measurements within the held rows', async () => {
    installResizeObserver();
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    const size = vi.spyOn(Map.prototype, 'set');
    try {
      const cap = 2_000;
      const synth = createSynthLogApi({ total: 50_000 });
      const pager = new LogPager(synth, input, { entries: cap });
      await pager.start();
      await pager.loadTail();
      const ref = createRef<LogStreamHandle>();
      mount({ pager, ref, wrap: true, prefetchRows: 0 });
      const measuredMaps = new Set<Map<unknown, unknown>>();
      for (let i = 0; i < 12; i += 1) {
        act(() => {
          ref.current?.scrollBy(1e9);
        });
        size.mockClear();
        for (const el of document.querySelectorAll('[data-log-row]')) resizeOf(el, 800, 72);
        // The maps keyed by ordinal that the measurement wrote to.
        for (const c of size.mock.contexts) if (c instanceof Map) measuredMaps.add(c);
        act(() => {
          vi.advanceTimersByTime(16);
        });
        await act(() => pager.loadTail());
        act(() => {
          vi.advanceTimersByTime(16);
        });
      }
      expect(pager.buffer.firstOrd).toBeGreaterThanOrEqual(10_000);
      const held = pager.buffer.endOrd - pager.buffer.firstOrd;
      expect(measuredMaps.size).toBeGreaterThan(0);
      for (const m of measuredMaps) {
        for (const k of m.keys()) {
          if (typeof k !== 'number') continue;
          expect(k, 'a measured ordinal still held').toBeGreaterThanOrEqual(pager.buffer.firstOrd);
          expect(k).toBeLessThan(pager.buffer.endOrd);
        }
        expect(m.size).toBeLessThanOrEqual(held);
      }
      pager.dispose();
    } finally {
      size.mockRestore();
      vi.useRealTimers();
    }
  }, 30_000);
});

describe('unit:log-stream-prefetch (plan #67)', () => {
  it('prefetchRows 50 waits for the reader; the default prefetches at once', async () => {
    // The next page's requests (a call of loadTail while one is in flight sends nothing).
    const a = await synthPager(1);
    const sent = a.synth.calls.length;
    const m = mount({ pager: a.pager, prefetchRows: 50 });
    await waitFor(() => {
      expect(rowOf(1)).not.toBeNull();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(a.synth.calls.length - sent).toBe(0);
    await scrollTo(960 * ROW);
    await waitFor(() => {
      expect(a.synth.calls.length - sent).toBe(1);
    });
    expect(a.synth.calls.at(-1)?.cursor).toBe(a.pager.buffer.cursorOf(1));
    m.unmount();

    const b = await synthPager(1);
    const before = b.synth.calls.length;
    mount({ pager: b.pager });
    await waitFor(() => {
      expect(b.synth.calls.length - before).toBe(1);
    });
  });
});

describe('unit:log-selection, unit:log-inspect', () => {
  const S1 = streamInfo({ app: 's1' });
  const S2 = streamInfo({ app: 's2' });
  const ms = (n: number): bigint => BigInt(n) * 1_000_000n;
  const ROWS = [
    { ts: ms(1000), level: 'info' as const, line: 'r0', stream: 0 },
    { ts: ms(1500), level: 'warn' as const, line: 'r1', stream: 1 },
    { ts: ms(2500), level: 'error' as const, line: 'r2', stream: 0 },
  ];

  async function selected(sel: Selection | null, onInspect?: LogStreamProps['onInspect']) {
    const api = scriptedLogsApi();
    const pager = new LogPager(api, input);
    void pager.start();
    const props: LogStreamProps = {
      pager,
      label: 'Log lines',
      wrap: false,
      onWrapChange: vi.fn(),
      onDirectionChange: vi.fn(),
      onRerun: vi.fn(),
      ...(onInspect === undefined ? {} : { onInspect }),
    };
    const ui = (s: Selection | null) => (
      <TimeZoneContext.Provider value="UTC">
        <SelectionContext.Provider value={s}>
          <LogStream {...props} />
        </SelectionContext.Provider>
      </TimeZoneContext.Provider>
    );
    const r = render(ui(sel));
    await act(() =>
      api.resolve(
        0,
        streamsResult(logFrame(ROWS, { streams: [{ app: 's1' }, { app: 's2' }] }), null),
      ),
    );
    return {
      ...r,
      rerenderSel: (s: Selection | null) => {
        r.rerender(ui(s));
      },
    };
  }

  const rowsWith = (attr: string): number[] =>
    [...document.querySelectorAll<HTMLElement>('[data-log-row]')]
      .filter((el) => el.hasAttribute(attr))
      .map((el) => Number(el.dataset['ord']));

  it('selected and muted rows per T25 §10', async () => {
    const v = await selected({ keys: [S1.key], fromMs: null, toMs: null });
    expect(rowsWith('data-selected')).toEqual([0, 2]);
    expect(rowsWith('data-muted')).toEqual([1]);
    expect(document.querySelector('[data-ord="1"]')?.textContent).not.toContain('selected');
    expect(document.querySelector('[data-ord="0"]')?.textContent).toContain('selected');
    v.rerenderSel({ keys: [], fromMs: 1000, toMs: 2000 });
    expect(rowsWith('data-selected')).toEqual([0, 1]);
    expect(rowsWith('data-muted')).toEqual([2]);
    v.rerenderSel({ keys: [S1.key], fromMs: 1000, toMs: 1001 });
    expect(rowsWith('data-selected')).toEqual([0]);
    expect(rowsWith('data-muted')).toEqual([1, 2]);
    v.rerenderSel({ keys: ['x'], fromMs: null, toMs: null });
    expect(rowsWith('data-selected')).toEqual([]);
    expect(rowsWith('data-muted')).toEqual([]);
    v.rerenderSel(null);
    expect(rowsWith('data-selected')).toEqual([]);
    expect(rowsWith('data-muted')).toEqual([]);
    expect(S2.key).not.toBe(S1.key);
  });

  it('a row click inspects it, unless a text selection is anchored in the row', async () => {
    const onInspect = vi.fn();
    await selected(null, onInspect);
    const row1 = document.querySelector<HTMLElement>('[data-ord="1"]');
    if (row1 === null) throw new Error('no row 1');
    fireEvent.click(row1);
    expect(onInspect).toHaveBeenCalledTimes(1);
    expect(onInspect.mock.calls[0]?.[0]).toEqual({
      type: 'logLine',
      streamKey: S2.key,
      labels: { app: 's2' },
      tsNs: 1500000000n,
      level: 'warn',
      line: 'r1',
      metadata: null,
      parsed: null,
    });
    expect(onInspect.mock.calls[0]?.[1]).toBe('pointer');
    expect(onInspect.mock.calls[0]?.[2]).toBe(row1);
    const text = row1.querySelector('[data-log-line]')?.firstChild ?? row1;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 1);
    const s = window.getSelection();
    s?.removeAllRanges();
    s?.addRange(range);
    fireEvent.click(row1);
    expect(onInspect).toHaveBeenCalledTimes(1);
    s?.removeAllRanges();
  });

  it('keyboard: Enter focuses the first row, ↓ moves, Enter inspects', async () => {
    const onInspect = vi.fn();
    await selected(null, onInspect);
    const sc = scroller();
    act(() => {
      sc.focus();
    });
    fireEvent.keyDown(sc, { key: 'Enter' });
    const row0 = document.querySelector<HTMLElement>('[data-ord="0"]');
    const row1 = document.querySelector<HTMLElement>('[data-ord="1"]');
    expect(document.activeElement).toBe(row0);
    expect(row0).toHaveAttribute('tabindex', '-1');
    fireEvent.keyDown(document.activeElement ?? sc, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(row1);
    fireEvent.keyDown(document.activeElement ?? sc, { key: 'Enter' });
    expect(onInspect).toHaveBeenCalledTimes(1);
    expect(onInspect.mock.calls[0]?.[0]).toMatchObject({ type: 'logLine', line: 'r1' });
    expect(onInspect.mock.calls[0]?.[1]).toBe('keyboard');
    expect(onInspect.mock.calls[0]?.[2]).toBe(row1);
  });
});

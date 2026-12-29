// unit:log-minimap (T26 §10 "press, drag, buttons"; T26-001 to T26-005, T26-010, T26-011):
// LogStream in jsdom with the minimap column.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOG_LEVELS } from '../data/logFrame';
import { jsonLine } from '../dev/logJsonLines';
import { createSynthLogApi } from '../dev/logSynth';
import { TimeZoneContext } from '../state/timeZone';
import { size } from '../styles/tokens';
import { installLayout } from '../test/fakeLayout';
import { logPos } from '../test/logScroll';
import { LogPager, type LogPagerInput } from './logPager';
import { LogStream, type LogStreamHandle, type LogStreamProps } from './LogStream';

const ROW = size['log-row'];
const ERROR = LOG_LEVELS.indexOf('error');
const INFO = LOG_LEVELS.indexOf('info');
/** The strip's height in jsdom (`installLayout`). */
const STRIP = 300;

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
  restore = installLayout({ width: 800, height: 400, strip: STRIP });
  // jsdom has no 2D context (the strip is then not drawn, T26 §9); MS9 records one.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});
afterEach(() => {
  restore();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** 10 000 rows, an error every 1 000 (rows 0, 1 000, …, 9 000) unless `levelOf` says otherwise. */
async function pager10k(levelOf: (i: number) => number = (i) => (i % 1000 === 0 ? ERROR : INFO)) {
  const synth = createSynthLogApi({ total: 10_000, levelOf });
  const pager = new LogPager(synth, input);
  await pager.start();
  for (let i = 1; i < 10; i += 1) await pager.loadTail();
  return pager;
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
  const r = render(
    <TimeZoneContext.Provider value="UTC">
      <LogStream {...props} />
    </TimeZoneContext.Provider>,
  );
  return { ...r, props };
}

const q = (sel: string): HTMLElement => {
  const el = document.querySelector<HTMLElement>(sel);
  if (el === null) throw new Error(`no ${sel}`);
  return el;
};
const scroller = (): HTMLElement => q('[data-log-scroller=""]');
const strip = (): HTMLElement => q('[data-log-minimap-strip]');
const box = (): HTMLElement => q('[data-log-minimap-box]');
const live = (): string | null | undefined =>
  document.querySelector('[data-log-filter-live]')?.textContent;

/** Lets a jump's commit and effects run. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}
/** The list's position as a row and px (#379: no `scrollTop`). */
const at = (el: HTMLElement = scroller()) => logPos(el);
/** Moves the shown list to row `row` at once. */
const moveTo = (row: number): void => {
  act(() => {
    handle.current?.scrollBy(-1e12);
    handle.current?.scrollBy(row * ROW);
  });
};

async function ready(): Promise<void> {
  await waitFor(() => {
    expect(document.querySelectorAll('[data-log-row]').length).toBeGreaterThan(0);
    expect(document.querySelector('[data-log-minimap-box]')).not.toBeNull();
    expect(Number(box().dataset['visible'])).toBeGreaterThan(0);
  });
}

describe('unit:log-minimap (LogStream)', () => {
  it('MS1 the column: a strip hidden from assistive technology, two buttons above it', async () => {
    mount(await pager10k());
    await ready();
    const column = q('[data-log-minimap]');
    expect(strip()).toHaveAttribute('aria-hidden', 'true');
    expect(strip()).not.toHaveAttribute('tabindex');
    expect(column).toContainElement(screen.getByRole('button', { name: 'Previous error' }));
    expect(column).toContainElement(screen.getByRole('button', { name: 'Next error' }));
    expect(box().dataset['top']).toBe('0');
  });

  it('MS2 a press outside the box centres the row under the pointer', async () => {
    mount(await pager10k());
    await ready();
    const visible = Number(box().dataset['visible']);
    const want = 5000 - Math.floor(visible / 2);
    fireEvent.pointerDown(strip(), { clientY: STRIP / 2, button: 0, pointerId: 1 });
    fireEvent.pointerUp(strip(), { clientY: STRIP / 2, button: 0, pointerId: 1 });
    await settle();
    expect(at()).toEqual({ index: want, offset: 0 });
    expect(box().dataset['top']).toBe(String(want));
  });

  it('MS3 a drag jumps at most once per animation frame; release ends it', async () => {
    mount(await pager10k());
    await ready();
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    act(() => {
      fireEvent.pointerDown(strip(), { clientY: 30, button: 0, pointerId: 1 });
    });
    const pressed = at();
    expect(pressed.index).toBeGreaterThan(0);
    act(() => {
      fireEvent.pointerMove(strip(), { clientY: 60, buttons: 1, pointerId: 1 });
      fireEvent.pointerMove(strip(), { clientY: 90, buttons: 1, pointerId: 1 });
      fireEvent.pointerMove(strip(), { clientY: 120, buttons: 1, pointerId: 1 });
    });
    expect(at()).toEqual(pressed);
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    // The last position wins: the row under 120 px, less the pointer's offset in the box.
    const visible = Number(box().dataset['visible']);
    expect(at()).toEqual({ index: 4000 - Math.floor(visible / 2), offset: 0 });
    const dragged = at();
    act(() => {
      fireEvent.pointerUp(strip(), { clientY: 120, button: 0, pointerId: 1 });
      fireEvent.pointerMove(strip(), { clientY: 200, buttons: 0, pointerId: 1 });
    });
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(at()).toEqual(dragged);
  });

  it('MS4 a press on the box keeps the pointer offset within it', async () => {
    mount(await pager10k());
    await ready();
    const visible = Number(box().dataset['visible']);
    // The box starts at 0 and is at least 4 px high: a press at 1 px is on it, at row 33.
    fireEvent.pointerDown(strip(), { clientY: 1, button: 0, pointerId: 1 });
    fireEvent.pointerMove(strip(), { clientY: 151, buttons: 1, pointerId: 1 });
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });
    fireEvent.pointerUp(strip(), { clientY: 151, button: 0, pointerId: 1 });
    await settle();
    // rowAtY(151) − rowAtY(1) = 5033 − 33: the top moves by the rows the pointer moved.
    expect(Number(box().dataset['top'])).toBe(5000);
    expect(visible).toBeGreaterThan(0);
  });

  it('MS5 Next error brings the next error to the second row and announces it', async () => {
    mount(await pager10k());
    await ready();
    const next = screen.getByRole('button', { name: 'Next error' });
    next.focus();
    fireEvent.click(next);
    await settle();
    expect(at()).toEqual({ index: 999, offset: 0 });
    expect(box().dataset['top']).toBe('999');
    expect(live()).toBe('Error 2 of 10 loaded lines, 00:59:59.000');
    expect(document.activeElement).toBe(next);
  });

  it('MS6 Previous error at the first error says so and moves nothing', async () => {
    mount(await pager10k());
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Previous error' }));
    await settle();
    expect(live()).toBe('No earlier error');
    expect(at()).toEqual({ index: 0, offset: 0 });
  });

  it('MS7 Next error past the last error says so', async () => {
    mount(await pager10k());
    await ready();
    moveTo(9500);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Next error' }));
    await settle();
    expect(live()).toBe('No later error');
    expect(at()).toEqual({ index: 9500, offset: 0 });
  });

  it('MS8 both buttons are disabled while the shown list has no error', async () => {
    mount(await pager10k(() => INFO));
    await ready();
    expect(screen.getByRole('button', { name: 'Previous error' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next error' })).toBeDisabled();
  });

  it('MS9 the strip draws once; scrolling moves only the box', async () => {
    const calls: { op: string; args: number[] }[] = [];
    const ctx = new Proxy(
      {},
      {
        get: (_t, op: string) =>
          op === 'canvas'
            ? undefined
            : (...args: number[]) => {
                calls.push({ op, args });
              },
        set: () => true,
      },
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () => ctx as unknown as CanvasRenderingContext2D,
    );
    mount(await pager10k());
    await ready();
    await waitFor(() => {
      expect(calls.filter((c) => c.op === 'clearRect').length).toBe(1);
    });
    // Ten bins hold one error each in about 33 rows: all as dense, all 4 px of the 12.
    const bars = calls.filter((c) => c.op === 'fillRect');
    expect(bars.length).toBe(10);
    for (const b of bars) expect(b.args[2]).toBe(4);
    const before = box().style.transform;
    for (const top of [100, 2000, 6000]) {
      moveTo(top);
      await settle();
    }
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(calls.filter((c) => c.op === 'clearRect').length).toBe(1);
    expect(box().style.transform).not.toBe(before);
    expect(box().dataset['top']).toBe('6000');
  });

  it('MS10 the Display menu toggles the minimap; off removes the column', async () => {
    const pager = await pager10k();
    const onMinimapChange = vi.fn();
    const r = mount(pager, { minimap: true, onMinimapChange });
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Display' }));
    const item = await screen.findByRole('menuitemcheckbox', { name: 'Minimap' });
    expect(item).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(item);
    expect(onMinimapChange).toHaveBeenCalledWith(false);
    r.rerender(
      <TimeZoneContext.Provider value="UTC">
        <LogStream {...r.props} minimap={false} />
      </TimeZoneContext.Provider>,
    );
    expect(document.querySelector('[data-log-minimap]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Next error' })).toBeNull();
  });

  it('MS11 without onMinimapChange there is no Display menu; the minimap is on by default', async () => {
    mount(await pager10k());
    await ready();
    expect(screen.queryByRole('button', { name: 'Display' })).toBeNull();
    expect(document.querySelector('[data-log-minimap]')).not.toBeNull();
  });

  it('MS12 over Filter lines the minimap maps the matches; Next error uses scrollToIndex', async () => {
    mount(await pager10k());
    await ready();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter lines' }), {
      target: { value: 'line 1' },
    });
    // 1, 10–19, 100–199, 1 000–1 999: 1 111 matches; the only error among them is row 1 000.
    await waitFor(() => {
      expect(document.querySelector('[data-log-filter-count]')?.textContent).toBe(
        '1,111 of 10,000',
      );
    });
    await waitFor(() => {
      expect(box().dataset['n']).toBe('1111');
    });
    const filtered = q('[data-log-filtered]');
    fireEvent.click(screen.getByRole('button', { name: 'Next error' }));
    await settle();
    expect(at(filtered)).toEqual({ index: 110, offset: 0 });
    expect(box().dataset['top']).toBe('110');
  });

  it('MS13 with a line tree open the minimap, its box and Next error still work (#369)', async () => {
    const synth = createSynthLogApi({
      total: 3_000,
      lineOf: jsonLine,
      levelOf: (i) => (i === 1_500 ? ERROR : INFO),
    });
    const pager = new LogPager(synth, input);
    await pager.start();
    for (let i = 1; i < 3; i += 1) await pager.loadTail();
    mount(pager);
    await ready();
    // Row 0 is JSON: open its tree (taller than a row), then step to the error.
    const disclosure = document.querySelector<HTMLElement>(
      '[data-log-row][data-ord="0"] [data-log-disclosure]',
    );
    expect(disclosure).not.toBeNull();
    if (disclosure !== null) fireEvent.click(disclosure);
    await waitFor(() => {
      expect(document.querySelector('[data-log-row][data-ord="0"] [role="tree"]')).not.toBeNull();
    });
    expect(box().dataset['n']).toBe('3000');
    const next = screen.getByRole('button', { name: 'Next error' });
    next.focus();
    fireEvent.click(next);
    await settle();
    await waitFor(() => {
      expect(box().dataset['top']).toBe('1499');
    });
    expect(live()).toMatch(/^Error 1 of 1 loaded lines, /);
    expect(document.activeElement).toBe(next);
  });
});

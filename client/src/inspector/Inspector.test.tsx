// unit:clipboard-denied, unit:inspector-focus, unit:inspector-crossfade and the edge sections of
// unit:inspector-model, through the sheet (T25-003, T25-008, T25-013, T25-015; plan #192 §5).
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatValue } from '../i18n/format';
import { P_ORIGIN, P_TARGET, pRequest, renderHost, stubReducedMotion } from '../test/inspectorKit';
import { selectionOf } from '../charts/inspectTarget';
import { frameOf } from '../test/geoKit';
import { N } from '../vis/geo/fixtures/series';
import { geoTarget } from '../vis/geo/targets';
import type { InspectorTarget, InspectRequest } from './types';

const S = { kind: 'time', base: 's' } as const;

let restore: () => void = () => undefined;
afterEach(() => {
  restore();
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, 'clipboard');
});

const titled = (title: string, o: Partial<InspectRequest> = {}): InspectRequest =>
  pRequest({ origin: { ...P_ORIGIN, title }, target: P_TARGET, ...o });

const layers = (): HTMLElement[] => [
  ...document.querySelectorAll<HTMLElement>('[data-inspector-content]'),
];

describe('unit:inspector-model (sheet)', () => {
  it('the fixed sections in order, and the empty ones say why', () => {
    restore = stubReducedMotion(true);
    const h = renderHost();
    h.inspect(pRequest());
    const aside = screen.getByRole('complementary', { name: 'p99 latency' });
    const sections = [...aside.querySelectorAll<HTMLElement>('[data-section]')].map(
      (s) => s.dataset['section'],
    );
    expect(sections).toEqual([
      'header',
      'value',
      'details',
      'labels',
      'pivots',
      'query',
      'actions',
    ]);
    h.inspect(
      pRequest({
        origin: { ...P_ORIGIN, query: null },
        target: {
          type: 'value',
          key: null,
          labels: {},
          name: 'T',
          value: NaN,
          tMs: null,
          state: null,
        },
      }),
    );
    expect(within(aside).getByText('no value')).toBeInTheDocument();
    expect(within(aside).getByText('No labels')).toBeInTheDocument();
    expect(within(aside).getByText('No query: run the panel first')).toBeInTheDocument();
  });
});

describe('unit:clipboard-denied', () => {
  it('"Couldn\'t copy" shows for 4 s', async () => {
    restore = stubReducedMotion(true);
    vi.useFakeTimers();
    const writeText = vi.fn(() => Promise.reject(new Error('denied')));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const h = renderHost();
    h.inspect(pRequest());
    fireEvent.click(screen.getByRole('button', { name: 'Copy value' }));
    expect(writeText).toHaveBeenCalledWith('2.84');
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText("Couldn't copy")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(3_999);
    });
    expect(screen.queryByText("Couldn't copy")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByText("Couldn't copy")).toBeNull();
  });
});

describe('unit:inspector-focus', () => {
  it('only a keyboard open focuses the heading', () => {
    restore = stubReducedMotion(true);
    const h = renderHost(<button type="button">outside</button>);
    const outside = screen.getByRole('button', { name: 'outside' });
    act(() => {
      outside.focus();
    });
    h.inspect(pRequest({ source: 'pointer' }));
    expect(document.activeElement).toBe(outside);
    h.inspect(pRequest({ source: 'keyboard' }));
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 2 }));
  });

  it('close: returnFocus, else the origin panel, else main', () => {
    restore = stubReducedMotion(true);
    const h = renderHost(
      <main id="main" tabIndex={-1}>
        <section data-panel-id="p1" tabIndex={-1} aria-label="panel">
          x
        </section>
      </main>,
    );
    const detached = document.createElement('button');
    h.inspect(pRequest({ source: 'keyboard', returnFocus: detached }));
    fireEvent.click(screen.getByRole('button', { name: 'Close Inspector' }));
    expect(document.activeElement).toBe(document.querySelector('[data-panel-id="p1"]'));
    h.inspect(pRequest({ source: 'keyboard', returnFocus: detached }));
    document.querySelector('[data-panel-id="p1"]')?.remove();
    fireEvent.click(screen.getByRole('button', { name: 'Close Inspector' }));
    expect(document.activeElement).toBe(document.getElementById('main'));
  });

  it('a disabled chip is described by its reason', () => {
    restore = stubReducedMotion(true);
    const h = renderHost();
    h.inspect(pRequest());
    const traces = screen.getByRole('link', { name: /Traces/ });
    expect(traces).toHaveAttribute('aria-disabled', 'true');
    const id = traces.getAttribute('aria-describedby') ?? '';
    expect(document.getElementById(id)?.textContent).toContain('Traces are not available yet');
    const logs = screen.getByRole('link', { name: /Logs ±1 min/ });
    expect(logs).not.toHaveAttribute('aria-disabled');
    expect(logs.getAttribute('href')).toContain('/t/acme/explore/logs');
  });

  it('the live region: at most one write per 500 ms, the latest wins', () => {
    restore = stubReducedMotion(true);
    vi.useFakeTimers();
    const h = renderHost();
    const live = (): string =>
      document.querySelector('[data-inspector-live]')?.textContent ?? '<none>';
    h.inspect(titled('A'));
    expect(live()).toBe(`Inspector: A, ${formatValue(2.84, S)} at 13:41:20`);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    h.inspect(titled('B'));
    act(() => {
      vi.advanceTimersByTime(100);
    });
    h.inspect(titled('C'));
    expect(live()).toBe(`Inspector: A, ${formatValue(2.84, S)} at 13:41:20`);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(live()).toBe(`Inspector: C, ${formatValue(2.84, S)} at 13:41:20`);
  });
});

describe('unit:inspector-crossfade', () => {
  it('normal motion: two layers for 150 ms, a third target drops the old one, close lingers', () => {
    restore = stubReducedMotion(false);
    vi.useFakeTimers();
    const h = renderHost();
    h.inspect(titled('A'));
    expect(layers()).toHaveLength(1);
    h.inspect(titled('B'));
    expect(layers()).toHaveLength(2);
    const old = layers().find((l) => l.hasAttribute('data-leaving'));
    expect(old).toBeDefined();
    expect(old).toHaveAttribute('inert');
    expect(old).toHaveAttribute('aria-hidden', 'true');
    expect(old?.textContent).toContain('A');
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(layers()).toHaveLength(1);
    expect(layers()[0]?.textContent).toContain('B');
    h.inspect(titled('C'));
    h.inspect(titled('D'));
    h.inspect(titled('E'));
    expect(layers().length).toBeLessThanOrEqual(2);
    fireEvent.click(screen.getByRole('button', { name: 'Close Inspector' }));
    expect(document.querySelector('[data-inspector][data-closing]')).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(199);
    });
    expect(document.querySelector('[data-inspector]')).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(document.querySelector('[data-inspector]')).toBeNull();
  });

  it('reduced motion: one layer at once, close unmounts at once', () => {
    restore = stubReducedMotion(true);
    const h = renderHost();
    h.inspect(titled('A'));
    h.inspect(titled('B'));
    expect(layers()).toHaveLength(1);
    expect(layers()[0]?.textContent).toContain('B');
    fireEvent.click(screen.getByRole('button', { name: 'Close Inspector' }));
    expect(document.querySelector('[data-inspector]')).toBeNull();
  });
});

describe('unit:inspector-viewkey', () => {
  const n = frameOf(N(), { opts: { groupBy: 'env' } });
  const agg = geoTarget(n, n.seq, { kind: 'aggregate' });
  const geoReq = (source: 'pointer' | 'keyboard'): InspectRequest => {
    const target: InspectorTarget = { type: 'geo', target: agg };
    return pRequest({
      origin: { ...P_ORIGIN, title: 'Latency map', unit: { kind: 'time', base: 'ms' } },
      target,
      selection: selectionOf(target),
      source,
    });
  };
  const entry = (name: string): HTMLElement =>
    within(
      document.querySelector<HTMLElement>(
        '[data-inspector-content]:not([data-leaving]) [data-section="members"]',
      ) as HTMLElement,
    ).getByRole('button', { name });
  const back = (): HTMLElement => screen.getByRole('button', { name: /^Back to / });
  const h2 = (): HTMLElement => screen.getByRole('heading', { level: 2 });
  const live = (): string => document.querySelector('[data-inspector-live]')?.textContent ?? '';

  function outsideFocused(): HTMLElement {
    const outside = screen.getByRole('button', { name: 'outside' });
    act(() => {
      outside.focus();
    });
    return outside;
  }

  it('normal motion: each push and pop leaves one inert layer for 150 ms and focuses the h2', () => {
    restore = stubReducedMotion(false);
    vi.useFakeTimers();
    const h = renderHost(<button type="button">outside</button>);
    const outside = outsideFocused();
    h.inspect(geoReq('pointer'));
    act(() => {
      vi.advanceTimersByTime(150);
    });
    // A pointer open keeps focus.
    expect(document.activeElement).toBe(outside);
    fireEvent.click(entry('e7'));
    expect(layers()).toHaveLength(2);
    const old = layers().find((l) => l.hasAttribute('data-leaving'));
    expect(old).toHaveAttribute('inert');
    expect(old?.textContent).toContain('other (12)');
    expect(document.activeElement).toBe(h2());
    expect(h2()).toHaveTextContent('e7');
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(layers()).toHaveLength(1);
    fireEvent.click(back());
    expect(layers()).toHaveLength(2);
    expect(document.activeElement).toBe(h2());
    expect(h2()).toHaveTextContent('other (12)');
    act(() => {
      vi.advanceTimersByTime(150);
    });
    // Three quick pushes: at most one leaving layer, the third on top.
    fireEvent.click(entry('e7'));
    fireEvent.click(back());
    fireEvent.click(entry('e8'));
    fireEvent.click(back());
    fireEvent.click(entry('e9'));
    expect(layers().filter((l) => l.hasAttribute('data-leaving')).length).toBeLessThanOrEqual(1);
    expect(layers().filter((l) => !l.hasAttribute('data-leaving'))).toHaveLength(1);
    expect(h2()).toHaveTextContent('e9');
    expect(document.activeElement).toBe(h2());
  });

  it('reduced motion: no leaving layer on a push or a pop; a keyboard open focuses the h2', () => {
    restore = stubReducedMotion(true);
    const h = renderHost(<button type="button">outside</button>);
    outsideFocused();
    h.inspect(geoReq('keyboard'));
    expect(document.activeElement).toBe(h2());
    fireEvent.click(entry('e7'));
    expect(layers()).toHaveLength(1);
    expect(document.activeElement).toBe(h2());
    fireEvent.click(back());
    expect(layers()).toHaveLength(1);
    expect(h2()).toHaveTextContent('other (12)');
    expect(document.activeElement).toBe(h2());
  });

  it('point P, then Q (key 1:0:root): as today; each announced, P again later too', () => {
    restore = stubReducedMotion(false);
    vi.useFakeTimers();
    const h = renderHost(<button type="button">outside</button>);
    const outside = outsideFocused();
    h.inspect(titled('P'));
    expect(document.activeElement).toBe(outside);
    expect(live()).toBe(`Inspector: P, ${formatValue(2.84, S)} at 13:41:20`);
    act(() => {
      vi.advanceTimersByTime(600);
    });
    h.inspect(titled('Q', { source: 'keyboard' }));
    expect(layers()).toHaveLength(2);
    expect(document.activeElement).toBe(h2());
    expect(live()).toBe(`Inspector: Q, ${formatValue(2.84, S)} at 13:41:20`);
    act(() => {
      vi.advanceTimersByTime(600);
    });
    h.inspect(titled('P'));
    expect(live()).toBe(`Inspector: P, ${formatValue(2.84, S)} at 13:41:20`);
    act(() => {
      vi.advanceTimersByTime(600);
    });
    // The same text again: cleared, then rewritten on the next frame.
    h.inspect(titled('P'));
    expect(live()).toBe('');
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(live()).toBe(`Inspector: P, ${formatValue(2.84, S)} at 13:41:20`);
  });

  it('reduced motion: P → Q replaces the layer at once', () => {
    restore = stubReducedMotion(true);
    const h = renderHost();
    h.inspect(titled('P'));
    h.inspect(titled('Q'));
    expect(layers()).toHaveLength(1);
    expect(layers()[0]?.textContent).toContain('Q');
  });
});

describe('unit:inspector-zoom (#282)', () => {
  function sized(): () => void {
    const w = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
    const h = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get: () => 400,
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get: () => 600,
    });
    return () => {
      if (w !== undefined) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', w);
      if (h !== undefined) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', h);
    };
  }

  it('opens from the origin row and shrinks back into it; an origin gone fades', () => {
    vi.useFakeTimers();
    const motion = stubReducedMotion(false);
    const unsize = sized();
    restore = () => {
      motion();
      unsize();
    };
    const row = document.createElement('div');
    row.getBoundingClientRect = () => new DOMRect(20, 300, 200, 18);
    document.body.append(row);
    const h = renderHost();
    h.inspect(titled('A', { zoom: { el: row, point: null } }));
    const aside = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-inspector]');
    expect(aside()?.style.getPropertyValue('--zoom-scale')).toBe('0.040');
    expect(aside()?.style.getPropertyValue('--zoom-x')).not.toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Close Inspector' }));
    expect(aside()).toHaveAttribute('data-zoom-close');
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(aside()).toBeNull();

    h.inspect(titled('B', { zoom: { el: row, point: null } }));
    row.remove();
    fireEvent.click(screen.getByRole('button', { name: 'Close Inspector' }));
    expect(aside()).toHaveAttribute('data-closing');
    expect(aside()).not.toHaveAttribute('data-zoom-close');
  });
});

// #847: the click that opens or expands the sheet may be the first of a double-click on the chart
// that the sheet then covers.
describe('unit:inspector-opening', () => {
  const aside = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-inspector]');
  const wait = (ms: number): void => {
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  };
  const move = (clientX: number, clientY: number): void => {
    document.dispatchEvent(new MouseEvent('pointermove', { clientX, clientY, bubbles: true }));
  };
  const pressed = (x: number, y: number): Partial<InspectRequest> => ({
    zoom: { el: document.body, point: { x, y, w: 0, h: 0 } },
  });

  it.each([true, false])(
    'takes no pointer for a double-click after it opens (reduced motion %s)',
    (reduced) => {
      vi.useFakeTimers();
      restore = stubReducedMotion(reduced);
      const h = renderHost();
      h.inspect(titled('A'));
      expect(aside()).toHaveAttribute('data-opening');
      // The second click may inspect too: the wait goes on.
      wait(100);
      h.inspect(titled('A'));
      wait(399);
      expect(aside()).toHaveAttribute('data-opening');
      wait(1);
      expect(aside()).not.toHaveAttribute('data-opening');
      // Another mark while it is expanded: the sheet stays usable.
      h.inspect(titled('B'));
      expect(aside()).not.toHaveAttribute('data-opening');
    },
  );

  it('waits when a click expands the collapsed sheet, not when Expand does', () => {
    vi.useFakeTimers();
    restore = stubReducedMotion(true);
    const h = renderHost();
    h.inspect(titled('A'));
    wait(500);
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Inspector' }));
    fireEvent.click(screen.getByRole('button', { name: 'Expand Inspector' }));
    expect(aside()).not.toHaveAttribute('data-opening');
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Inspector' }));
    h.inspect(titled('B'));
    expect(aside()).not.toHaveAttribute('data-collapsed');
    expect(aside()).toHaveAttribute('data-opening');
    wait(500);
    expect(aside()).not.toHaveAttribute('data-opening');
  });

  it('a keyboard open does not wait', () => {
    vi.useFakeTimers();
    restore = stubReducedMotion(true);
    renderHost().inspect(titled('A', { source: 'keyboard' }));
    expect(aside()).not.toHaveAttribute('data-opening');
  });

  it('ends once the pointer has left the pressed point', () => {
    vi.useFakeTimers();
    restore = stubReducedMotion(true);
    renderHost().inspect(titled('A', pressed(200, 100)));
    move(203, 102);
    expect(aside()).toHaveAttribute('data-opening');
    move(240, 100);
    expect(aside()).not.toHaveAttribute('data-opening');
  });
});

// unit:inspector-colour (owner decision 2026-12-01, T25 §4.4): the context accent, the level chip
// with its glyph and name, the marked line, the query's tokens and the reasons as tooltips.
describe('unit:inspector-colour', () => {
  it("a log line: the level's accent and chip, its words marked, the query highlighted", async () => {
    restore = stubReducedMotion(true);
    const h = renderHost();
    h.inspect(
      pRequest({
        origin: {
          ...P_ORIGIN,
          title: 'Errors',
          query: { lang: 'logql', text: '{namespace="shop"} |= "checkout"' },
        },
        target: {
          type: 'logLine',
          streamKey: 's1',
          labels: { namespace: 'shop', app: 'web' },
          tsNs: 1_700_000_000_000_000_000n,
          level: 'error',
          line: 'checkout failed: upstream error',
          metadata: null,
          parsed: null,
        },
      }),
    );
    const layer = layers()[0];
    expect(layer?.dataset['accent']).toBe('level');
    const chip = layer?.querySelector('[data-accent-chip]');
    expect(chip?.textContent).toBe('ERRError');
    const value = layer?.querySelector('[data-inspector-value]');
    expect(value?.textContent).toBe('checkout failed: upstream error');
    // The highlighters load on the first open.
    await waitFor(() => {
      expect(value?.querySelector('mark')).not.toBeNull();
    });
    expect([...(value?.querySelectorAll('mark') ?? [])].map((m) => m.textContent)).toEqual([
      'checkout',
      'failed',
      'error',
    ]);
    const code = layer?.querySelector('[data-section="query"] code');
    expect(code?.textContent).toBe('{namespace="shop"} |= "checkout"');
    expect(code?.querySelectorAll('span').length).toBeGreaterThan(3);
  });

  it('a series point: the series accent and no chip; a reason is the tooltip it is described by', () => {
    restore = stubReducedMotion(true);
    const h = renderHost();
    h.inspect(pRequest());
    const layer = layers()[0];
    expect(layer?.dataset['accent']).toBe('series');
    expect(layer?.querySelector('[data-accent-chip]')).toBeNull();
    const pin = screen.getByRole('button', { name: /Pin/ });
    const tip = document.getElementById(pin.getAttribute('aria-describedby') ?? '');
    expect(tip?.textContent).toContain('Available with investigations');
    expect(tip?.parentElement).toBe(pin.parentElement);
  });
});

describe('unit:inspector-create-alert (#527, T25-015)', () => {
  it('with onCreateAlert: called with the request', () => {
    restore = stubReducedMotion(true);
    const onCreateAlert = vi.fn<(req: InspectRequest) => string | null>(() => null);
    const h = renderHost(null, { onCreateAlert });
    const req = pRequest();
    h.inspect(req);
    const button = screen.getByRole('button', { name: 'Create alert' });
    expect(button).not.toHaveAttribute('aria-disabled');
    fireEvent.click(button);
    expect(onCreateAlert).toHaveBeenCalledTimes(1);
    expect(onCreateAlert.mock.calls[0]?.[0]).toMatchObject({
      target: req.target,
      origin: req.origin,
    });
  });

  it('without it: disabled with its reason', () => {
    restore = stubReducedMotion(true);
    const h = renderHost();
    h.inspect(pRequest());
    const button = screen.getByRole('button', { name: /Create alert/ });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    const id = button.getAttribute('aria-describedby') ?? '';
    expect(document.getElementById(id)?.textContent).toContain('Available with alerting');
  });

  it('a refusal shows under the chip for 4 s', () => {
    restore = stubReducedMotion(true);
    vi.useFakeTimers();
    const onCreateAlert = vi.fn(() => 'Save the board first: an alert links to a saved panel');
    const h = renderHost(null, { onCreateAlert });
    h.inspect(pRequest());
    fireEvent.click(screen.getByRole('button', { name: 'Create alert' }));
    expect(screen.getByText('Save the board first: an alert links to a saved panel')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(3_999);
    });
    expect(
      screen.queryByText('Save the board first: an alert links to a saved panel'),
    ).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByText('Save the board first: an alert links to a saved panel')).toBeNull();
  });
});

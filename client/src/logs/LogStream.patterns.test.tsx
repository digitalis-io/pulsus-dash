// unit:log-patterns-view (#376 §4, §5.1, file S): `LogStream` in jsdom with Show › Patterns: the
// toolbar, the server source per pager and baseline, the rows, sort, states, the announcement, the
// keys, Lines keeping its top row, and motion only under full motion (T26-040, T26-041, T26-045 to
// T26-050, T26-052, VIZ-035, VL-016).
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef, useState, type Ref } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Api } from '../api/Api';
import { ApiError, type PatternBaseline } from '../api/types';
import { TimeZoneContext } from '../state/timeZone';
import { installLayout } from '../test/fakeLayout';
import { logPos } from '../test/logScroll';
import { logFrame, pageRows, streamsResult } from '../test/logFrames';
import { patternsR, scriptedPatternsApi } from '../test/patternsFixture';
import { scriptedLogsApi } from '../test/scriptedLogsApi';
import type { LogFrame } from '../data/logFrame';
import { at, linesFrame, P1, Q } from '../test/patternLines';
import { statusesResult } from '../test/statusApi';
import { LoadedPatterns } from './loadedPatterns';
import { LogPager, type LogPagerInput } from './logPager';
import { LogStream, type LogStreamHandle } from './LogStream';
import type { LogMode } from './patternMode';

const input: LogPagerInput = {
  tenant: 't1',
  query: '{app="checkout"}',
  vars: { env: 'prod' },
  filters: [{ key: 'zone', value: 'a' }],
  fromMs: 1795089600000,
  toMs: 1795093200000,
  widthPx: 800,
  direction: 'backward',
  timeoutMs: 9000,
};
const SENT = {
  query: '{app="checkout"}',
  fromMs: 1795089600000,
  toMs: 1795093200000,
  baseline: '7d',
  vars: { env: 'prod' },
  filters: [{ key: 'zone', value: 'a' }],
  timeoutMs: 9000,
};

let restore: () => void = () => undefined;
beforeEach(() => {
  restore = installLayout({ width: 800, height: 400 });
});
afterEach(() => {
  restore();
  vi.useRealTimers();
});

interface HostProps {
  readonly pager: LogPager;
  readonly api?: Pick<Api, 'queryPatterns'> | undefined;
  readonly mode?: LogMode;
  readonly baseline?: PatternBaseline;
  readonly compact?: boolean;
  readonly streamRef?: Ref<LogStreamHandle>;
}

/** The caller of `LogStream`: Show and Baseline are its state, as Explore and the panel keep them. */
function Host(p: HostProps) {
  const [mode, setMode] = useState<LogMode>(p.mode ?? 'lines');
  const [baseline, setBaseline] = useState<PatternBaseline>(p.baseline ?? '7d');
  return (
    <TimeZoneContext.Provider value="UTC">
      <LogStream
        pager={p.pager}
        label="Log lines"
        wrap={false}
        onWrapChange={vi.fn()}
        onDirectionChange={vi.fn()}
        onRerun={vi.fn()}
        mode={mode}
        compact={p.compact === true}
        onModeChange={setMode}
        patternBaseline={baseline}
        onPatternBaselineChange={setBaseline}
        {...(p.api === undefined ? {} : { patternsApi: p.api })}
        {...(p.streamRef === undefined ? {} : { ref: p.streamRef })}
      />
    </TimeZoneContext.Provider>
  );
}

/** A pager of `n` lines `p0r<i>` and a `LogStream` over it. */
async function mount(o: Omit<HostProps, 'pager'> & { n?: number } = {}) {
  const logs = scriptedLogsApi();
  const pager = new LogPager(logs, input);
  void pager.start();
  const r = render(<Host pager={pager} {...o} />);
  await act(() => logs.resolve(0, streamsResult(logFrame(pageRows(0, o.n ?? 3)), null)));
  return { ...r, logs, pager, user: userEvent.setup() };
}

const show = () => screen.queryByRole('radiogroup', { name: 'Show' });
const lists = (): HTMLElement | null => document.querySelector('[data-log-lists]');
const patternRows = (): HTMLElement[] => [
  ...document.querySelectorAll<HTMLElement>('[data-pattern-row]'),
];
const translateY = (el: HTMLElement | undefined): number =>
  Number(/translateY\((-?[\d.]+)px\)/.exec(el?.style.transform ?? '')?.[1] ?? NaN);
const templates = (): string[] => patternRows().map((r) => r.getAttribute('title') ?? '');

async function toPatterns(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  const g = show();
  if (g === null) throw new Error('no Show control');
  await user.click(within(g).getByRole('radio', { name: 'Patterns' }));
}
async function toLines(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  const g = show();
  if (g === null) throw new Error('no Show control');
  await user.click(within(g).getByRole('radio', { name: 'Lines' }));
}
async function pick(user: ReturnType<typeof userEvent.setup>, select: RegExp, option: string) {
  await user.click(screen.getByRole('button', { name: select }));
  await user.click(await screen.findByRole('option', { name: option }));
}

describe('unit:log-patterns-view (LogStream)', () => {
  it('Show needs api: none without patternsApi; Lines with it', async () => {
    const a = await mount();
    expect(show()).toBeNull();
    a.unmount();
    await mount({ api: scriptedPatternsApi() });
    const g = show();
    expect(g).not.toBeNull();
    expect(within(g ?? document.body).getByRole('radio', { name: 'Lines' })).toBeChecked();
  });

  it('Patterns hides line controls: Baseline and Sort instead; the lines inert', async () => {
    await mount({ api: scriptedPatternsApi(), mode: 'patterns' });
    expect(screen.queryByRole('searchbox', { name: 'Filter lines' })).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: 'Order' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Wrap lines' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Display' })).toBeNull();
    expect(screen.getByRole('button', { name: /Baseline/ })).toHaveTextContent('7 days earlier');
    expect(screen.getByRole('button', { name: /Sort/ })).toHaveTextContent('Care');
    expect(lists()).toHaveAttribute('inert');
  });

  it('on a phone Baseline and Sort are in the Display menu, beside Show', async () => {
    const api = scriptedPatternsApi();
    const a = await mount({ api, mode: 'patterns', compact: true });
    expect(screen.queryByRole('button', { name: /Baseline|Sort/ })).toBeNull();
    await a.user.click(screen.getByRole('button', { name: 'Display' }));
    expect(screen.getByRole('menuitemradio', { name: '7 days earlier' })).toBeChecked();
    expect(screen.getByRole('menuitemradio', { name: 'Care' })).toBeChecked();
    await a.user.click(screen.getByRole('menuitemradio', { name: 'Previous window' }));
    await waitFor(() => {
      expect(api.calls.at(-1)?.req.baseline).toBe('prev');
    });
    await a.user.click(screen.getByRole('button', { name: 'Display' }));
    await a.user.click(screen.getByRole('menuitemradio', { name: 'A–Z' }));
    await a.user.click(screen.getByRole('button', { name: 'Display' }));
    expect(screen.getByRole('menuitemradio', { name: 'A–Z' })).toBeChecked();
  });

  it('one call per pager and baseline', async () => {
    const api = scriptedPatternsApi();
    const a = await mount({ api });
    await toPatterns(a.user);
    expect(api.calls).toHaveLength(1);
    expect(api.queryPatterns).toHaveBeenCalledWith('t1', SENT, expect.any(AbortSignal));
    await api.calls[0]?.resolve(patternsR());
    await toLines(a.user);
    await toPatterns(a.user);
    expect(api.calls).toHaveLength(1);
    await pick(a.user, /Baseline/, 'Previous window');
    await waitFor(() => {
      expect(api.calls).toHaveLength(2);
    });
    expect(api.calls[1]?.req.baseline).toBe('prev');
    await pick(a.user, /Baseline/, '7 days earlier');
    expect(api.calls).toHaveLength(2);
    // Unmount and mount again over the same pager (full screen): nothing is sent.
    a.unmount();
    const b = render(<Host pager={a.pager} api={api} mode="patterns" />);
    await screen.findAllByRole('listitem');
    expect(api.calls).toHaveLength(2);
    // A new pager while the old one's prev call is in flight: one call for it; the old aborts.
    const logs2 = scriptedLogsApi();
    const pager2 = new LogPager(logs2, input);
    void pager2.start();
    b.rerender(<Host pager={pager2} api={api} mode="patterns" />);
    await waitFor(() => {
      expect(api.calls).toHaveLength(3);
    });
    expect(api.calls[2]?.req.baseline).toBe('7d');
    a.pager.dispose();
    expect(api.calls[1]?.signal?.aborted).toBe(true);
  });

  it('rows: 24 px, the NEW badge, counts, marks, the title, positions and the sparkline', async () => {
    const api = scriptedPatternsApi();
    await mount({ api, mode: 'patterns' });
    await api.calls[0]?.resolve(patternsR());
    await waitFor(() => {
      expect(patternRows()).toHaveLength(3);
    });
    const rows = patternRows();
    expect(rows.map(translateY)).toEqual([0, 24, 48]);
    const [a, get, user] = rows;
    expect(a?.textContent).toBe(
      'NEW, absent from the baseline. 1,832 lines. timeout calling payments after <_>',
    );
    expect(a?.querySelector('[data-pattern-new]')).not.toBeNull();
    expect(get?.querySelector('[data-pattern-new]')).toBeNull();
    expect(user?.querySelector('[data-pattern-new]')).toBeNull();
    expect(get?.querySelectorAll('[data-pattern-mark]')).toHaveLength(3);
    expect(get).toHaveAttribute('title', 'GET <_> <_> <_>');
    expect(rows.map((r) => r.getAttribute('aria-posinset'))).toEqual(['1', '2', '3']);
    expect(rows.map((r) => r.getAttribute('aria-setsize'))).toEqual(['3', '3', '3']);
    expect(rows.every((r) => r.getAttribute('role') === 'listitem')).toBe(true);
    expect(a?.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  it('sort select: Count, A–Z; a remount is Care', async () => {
    const api = scriptedPatternsApi();
    const a = await mount({ api, mode: 'patterns' });
    await api.calls[0]?.resolve(patternsR());
    await waitFor(() => {
      expect(patternRows()).toHaveLength(3);
    });
    await pick(a.user, /Sort/, 'Count');
    expect(templates()).toEqual([
      'timeout calling payments after <_>',
      'GET <_> <_> <_>',
      'user=<_> logged in',
    ]);
    await pick(a.user, /Sort/, 'A–Z');
    await waitFor(() => {
      expect(templates()).toEqual([
        'GET <_> <_> <_>',
        'timeout calling payments after <_>',
        'user=<_> logged in',
      ]);
    });
    a.unmount();
    render(<Host pager={a.pager} api={api} mode="patterns" />);
    expect(await screen.findByRole('button', { name: /Sort/ })).toHaveTextContent('Care');
    await waitFor(() => {
      expect(templates()[0]).toBe('timeout calling payments after <_>');
    });
  });

  it('states: loading, error with Retry, the cap, an empty baseline, an abort', async () => {
    const api = scriptedPatternsApi();
    const a = await mount({ api, mode: 'patterns' });
    expect(await screen.findByText('Loading patterns…')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('list', { name: 'Log patterns' })).toHaveAttribute(
        'aria-busy',
        'true',
      );
    });
    await api.calls[0]?.reject(new ApiError('timeout', 'timed out'));
    expect(await screen.findByText('Could not load patterns.')).toBeInTheDocument();
    await a.user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(api.calls).toHaveLength(2);
    await api.calls[1]?.resolve(patternsR({ truncated: true }));
    await waitFor(() => {
      expect(patternRows()).toHaveLength(3);
    });
    expect(document.querySelector('[data-pattern-summary]')?.textContent).toContain(
      '· top 1,000 patterns',
    );
    await pick(a.user, /Baseline/, '1 day earlier');
    await api.calls[2]?.resolve(patternsR({ baselineEmpty: true }));
    await waitFor(() => {
      expect(document.querySelector('[data-pattern-summary]')?.textContent).toBe(
        'No lines in the baseline window; NEW is not shown',
      );
    });
    expect(document.querySelector('[data-pattern-new]')).toBeNull();
    await pick(a.user, /Baseline/, 'Previous window');
    await api.calls[3]?.reject(new DOMException('The operation was aborted.', 'AbortError'));
    expect(screen.queryByText('Could not load patterns.')).toBeNull();
  });

  it('announce: "3 patterns, 1 new" in the polite region', async () => {
    const api = scriptedPatternsApi();
    await mount({ api, mode: 'patterns' });
    await api.calls[0]?.resolve(patternsR());
    await waitFor(() => {
      expect(document.querySelector('[data-log-patterns-live]')?.textContent).toBe(
        '3 patterns, 1 new',
      );
    });
  });

  it('keys: the region, Enter, ↓, ↑; a sort keeps the focused row', async () => {
    const api = scriptedPatternsApi();
    const a = await mount({ api, mode: 'patterns' });
    await api.calls[0]?.resolve(patternsR());
    await waitFor(() => {
      expect(patternRows()).toHaveLength(3);
    });
    const region = screen.getByRole('region', { name: 'Log patterns' });
    expect(region).toHaveAttribute('tabindex', '0');
    region.focus();
    fireEvent.keyDown(region, { key: 'Enter' });
    expect(document.activeElement).toBe(patternRows()[0]);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(patternRows()[1]);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(patternRows()[0]);
    // GET was the active row; Sort › A–Z moves focus to the Sort select, and the list keeps GET as
    // its tab target, in view (#376 r1): Tab from Sort lands on it, wherever it sorted to.
    const getRow = (): HTMLElement | undefined =>
      patternRows().find((r) => r.getAttribute('title') === 'GET <_> <_> <_>');
    act(() => {
      getRow()?.focus();
    });
    await pick(a.user, /Sort/, 'A–Z');
    await waitFor(() => {
      expect(templates()[0]).toBe('GET <_> <_> <_>');
    });
    const sortButton = screen.getByRole('button', { name: /Sort/ });
    // The closing list gives the focus back a frame later.
    await waitFor(() => {
      expect(document.activeElement).toBe(sortButton);
    });
    expect(getRow()).toHaveAttribute('tabindex', '0');
    expect(patternRows().filter((r) => r.getAttribute('tabindex') === '0')).toHaveLength(1);
    expect(region).toHaveAttribute('tabindex', '-1');
    const scroller = region;
    const top = translateY(getRow());
    expect(top).toBeGreaterThanOrEqual(scroller.scrollTop);
    expect(top + 24).toBeLessThanOrEqual(scroller.scrollTop + scroller.clientHeight);
    // Tab from Sort: the next tab stop is GET's row. jsdom does not apply `inert`, so the browser's
    // Tab order is read here: focusable in document order, outside the inert lines and minimap.
    const tabStops = [
      ...document.querySelectorAll<HTMLElement>('button, input, [tabindex]'),
    ].filter(
      (el) => el.tabIndex >= 0 && !el.hasAttribute('disabled') && el.closest('[inert]') === null,
    );
    expect(tabStops[tabStops.indexOf(sortButton) + 1]).toBe(getRow());
  });

  it('a new answer without the active pattern: the first row is the tab target', async () => {
    const api = scriptedPatternsApi();
    const a = await mount({ api, mode: 'patterns' });
    await api.calls[0]?.resolve(patternsR());
    await waitFor(() => {
      expect(patternRows()).toHaveLength(3);
    });
    act(() => {
      patternRows()
        .find((r) => r.getAttribute('title') === 'user=<_> logged in')
        ?.focus();
    });
    await pick(a.user, /Baseline/, '1 day earlier');
    const [first, second] = patternsR().patterns;
    if (first === undefined || second === undefined) throw new Error('R has rows');
    await api.calls[1]?.resolve(patternsR({ patterns: [first, second] }));
    await waitFor(() => {
      expect(patternRows()).toHaveLength(2);
    });
    expect(patternRows()[0]).toHaveAttribute('tabindex', '0');
    expect(patternRows()[1]).toHaveAttribute('tabindex', '-1');
  });

  it('the active row scrolled just out of view (overscan keeps it mounted): the region is the tab stop', async () => {
    const api = scriptedPatternsApi();
    await mount({ api, mode: 'patterns' });
    // 40 rows of 24 px in a 400 px scroller.
    const [first] = patternsR().patterns;
    if (first === undefined) throw new Error('R has rows');
    const many = Array.from({ length: 40 }, (_, i) => ({
      ...first,
      template: `job ${String(i).padStart(2, '0')} done in <_>`,
      total: 1000 - i,
      status: 'seen' as const,
    }));
    await api.calls[0]?.resolve(patternsR({ patterns: many }));
    const region = await screen.findByRole('region', { name: 'Log patterns' });
    await waitFor(() => {
      expect(patternRows().length).toBeGreaterThan(0);
    });
    region.focus();
    fireEvent.keyDown(region, { key: 'Enter' });
    const row0 = patternRows()[0];
    expect(document.activeElement).toBe(row0);
    expect(region).toHaveAttribute('tabindex', '-1');
    // Scrolled 48 px: row 0 is above the viewport, still mounted by the overscan.
    await act(async () => {
      region.scrollTop = 48;
      fireEvent.scroll(region);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(row0?.isConnected).toBe(true);
    expect(row0).toHaveAttribute('tabindex', '0');
    expect(region).toHaveAttribute('tabindex', '0');
    // Back in view: the row takes Tab again.
    await act(async () => {
      region.scrollTop = 0;
      fireEvent.scroll(region);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(region).toHaveAttribute('tabindex', '-1');
  });

  it('Lines keeps its top row: no range request, and the fade only after a switch', async () => {
    const api = scriptedPatternsApi();
    const ref = createRef<LogStreamHandle>();
    const a = await mount({ api, n: 400, streamRef: ref });
    expect(lists()).not.toHaveAttribute('data-fade');
    act(() => {
      ref.current?.scrollToOrd(120);
    });
    const scroller = (): HTMLElement => {
      const el = document.querySelector<HTMLElement>('[data-log-scroller]');
      if (el === null) throw new Error('no scroller');
      return el;
    };
    /** The ordinal of the list's top row (#379: its position's index). */
    const topOrd = (): number => {
      const top = logPos(scroller()).index;
      const row = [...scroller().querySelectorAll<HTMLElement>('[data-log-row]')].find(
        (r) => Number(r.dataset['index']) === top,
      );
      return Number(row?.dataset['ord'] ?? NaN);
    };
    await waitFor(() => {
      expect(topOrd()).toBe(120);
    });
    const calls = a.logs.calls.length;
    await toPatterns(a.user);
    expect(lists()).toHaveAttribute('inert');
    await toLines(a.user);
    expect(lists()).not.toHaveAttribute('inert');
    expect(topOrd()).toBe(120);
    expect(a.logs.calls).toHaveLength(calls);
    expect(lists()).toHaveAttribute('data-fade');
  });

  it('motion only under full: every animation of both modules', () => {
    const read = (f: string) => readFileSync(join(process.cwd(), 'src/logs', f), 'utf8');
    for (const css of [read('LogStream.module.css'), read('PatternList.module.css')]) {
      const rules = css.split('}').filter((r) => /animation\s*:/.test(r));
      expect(rules.length).toBeGreaterThan(0);
      for (const r of rules) {
        const selector = r.slice(0, r.indexOf('{')).trim().split('\n').at(-1) ?? '';
        expect(selector, r).toMatch(/^:global\(:where\(:root\[data-motion='full'\]\)\)/);
      }
    }
    // The late NEW badge fades in under full motion only (T26-047, VL-016, #377).
    expect(read('PatternList.module.css')).toMatch(
      /:global\(:where\(:root\[data-motion='full'\]\)\) \.badge\[data-late\] \{\s*animation:/,
    );
  });
});

// #377 §5.3 (file S): the loaded source of a `pipeline` answer (T26-044, T26-047 to T26-049,
// T26-052).
const PIPELINE = { kind: 'pipeline' as const, planned: patternsR().planned };
/** Q's templates in Care order before any status: total, then code units. */
const Q_CARE = [
  '(retry <_>)',
  '<_>',
  'GET <_> <_> <_>',
  'a:<_>',
  'status=<_> path="/a"',
  'timeout calling payments after <_>',
  'user=alice logged in',
];
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const job = (i: number): string =>
  `job ${LETTERS[Math.floor(i / 26)] ?? ''}${LETTERS[i % 26] ?? ''} started`;
/** `n` templates `job <word> started`, template i on n − i lines. */
function jobsFrame(n: number): LogFrame {
  const lines: string[] = [];
  for (let i = 0; i < n; i++) for (let j = i; j < n; j++) lines.push(job(i));
  return linesFrame(lines, at(12, 10));
}
/** The loaded-source tests' pagers, disposed after each test (their timers with them). */
const pagers: LogPager[] = [];
/** A test clock for the status calls' 2 s rule. */
interface Clock {
  t: number;
}

/** A pager over `frame` (one page) and `LogStream` in Lines; `seed` runs before the first render. */
async function mountLoaded(
  o: {
    frame?: LogFrame;
    seed?: (pager: LogPager) => void;
    caps?: { entries: number };
    cursor?: string;
  } = {},
) {
  const logs = scriptedLogsApi();
  const pager = new LogPager(logs, input, o.caps);
  pagers.push(pager);
  void pager.start();
  o.seed?.(pager);
  const api = scriptedPatternsApi();
  const r = render(<Host pager={pager} api={api} />);
  await act(() =>
    logs.resolve(0, streamsResult(o.frame ?? linesFrame(Q, at(12, 0, 30)), o.cursor ?? null)),
  );
  return { ...r, logs, pager, api, user: userEvent.setup() };
}

/** Seeds the pager's `LoadedPatterns` on a test clock. */
function seeded(clock: Clock, max?: number): (pager: LogPager) => void {
  return (pager) => {
    pager.patterns.loaded(
      () =>
        new LoadedPatterns(pager, { now: () => clock.t, ...(max === undefined ? {} : { max }) }),
    );
  };
}

/** Moves the test clock on and pumps (the gap timer's work). */
async function tick(pager: LogPager, clock: Clock, ms: number): Promise<void> {
  clock.t += ms;
  await act(async () => {
    (pager.patterns.peekLoaded() as LoadedPatterns | null)?.pump();
    await new Promise((r) => setTimeout(r, 0));
  });
}

const rowOf = (template: string): HTMLElement | undefined =>
  patternRows().find((r) => r.getAttribute('title') === template);
const summary = (): string => document.querySelector('[data-pattern-summary]')?.textContent ?? '';
/** The templates call `i` sent. */
const sentOf = (api: ReturnType<typeof scriptedPatternsApi>, i: number): readonly string[] =>
  api.calls[i]?.req.templates ?? [];
const badges = (): HTMLElement[] => [
  ...document.querySelectorAll<HTMLElement>('[data-pattern-new]'),
];

describe('unit:log-patterns-view (LogStream, loaded source)', () => {
  afterEach(() => {
    for (const p of pagers.splice(0)) p.dispose();
  });

  it('built when shown: none before Patterns; kept by Lines; disposed with the pager', async () => {
    const a = await mountLoaded();
    expect(a.pager.patterns.peekLoaded()).toBeNull();
    await toPatterns(a.user);
    await a.api.calls[0]?.resolve(PIPELINE);
    await waitFor(() => {
      expect(patternRows()).toHaveLength(7);
    });
    const lp = a.pager.patterns.peekLoaded();
    expect(lp).not.toBeNull();
    await toLines(a.user);
    expect(a.pager.patterns.peekLoaded()).toBe(lp);
    const dispose = vi.spyOn(lp as LoadedPatterns, 'dispose');
    a.pager.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('loaded rows: 7 rows without badges while checking; the templates in Care order', async () => {
    const a = await mountLoaded();
    await toPatterns(a.user);
    await a.api.calls[0]?.resolve(PIPELINE);
    await waitFor(() => {
      expect(patternRows()).toHaveLength(7);
    });
    await waitFor(() => {
      expect(a.api.calls).toHaveLength(2);
    });
    expect(badges()).toHaveLength(0);
    expect(summary()).toBe(
      '7 patterns · 0 new · baseline 7 days earlier · from 7 loaded lines · Checking the baseline…',
    );
    expect(a.api.calls[1]?.req).toEqual({ ...SENT, templates: Q_CARE });
    expect(screen.queryByText(/stream selector only/)).toBeNull();
  });

  it('late badge: fades in when it arrives while shown; a re-sort keeps it; per baseline', async () => {
    const clock: Clock = { t: 0 };
    const a = await mountLoaded({ seed: seeded(clock) });
    await toPatterns(a.user);
    await a.api.calls[0]?.resolve(PIPELINE);
    await waitFor(() => {
      expect(a.api.calls).toHaveLength(2);
    });
    const p1New = (t: readonly string[]) =>
      statusesResult(t.map((x) => (x === P1 ? 'new' : 'seen')));
    await a.api.calls[1]?.resolve(p1New(sentOf(a.api, 1)));
    await waitFor(() => {
      expect(templates()[0]).toBe(P1);
    });
    const badge = rowOf(P1)?.querySelector('[data-pattern-new]');
    expect(badge).toHaveAttribute('data-late');
    await pick(a.user, /Sort/, 'Count');
    await waitFor(() => {
      expect(templates()[0]).toBe('(retry <_>)');
    });
    expect(rowOf(P1)?.querySelector('[data-pattern-new]')).toBe(badge);
    expect(badge).toHaveAttribute('data-late');
    // Another baseline: its own route answer, then its own statuses, 2 s after the last send.
    await pick(a.user, /Baseline/, '1 day earlier');
    expect(a.api.calls[2]?.req.baseline).toBe('1d');
    clock.t += 2000;
    await a.api.calls[2]?.resolve(PIPELINE);
    await waitFor(() => {
      expect(a.api.calls).toHaveLength(4);
    });
    expect(a.api.calls[3]?.req.baseline).toBe('1d');
    expect(badges()).toHaveLength(0);
    await a.api.calls[3]?.resolve(p1New(sentOf(a.api, 3)));
    await waitFor(() => {
      expect(rowOf(P1)?.querySelector('[data-pattern-new]')).toHaveAttribute('data-late');
    });
  });

  it('known badge: a row mounted with its status never fades', async () => {
    const clock: Clock = { t: 0 };
    const a = await mountLoaded({ frame: jobsFrame(60), seed: seeded(clock) });
    await toPatterns(a.user);
    await pick(a.user, /Sort/, 'Count');
    await a.api.calls[0]?.resolve(PIPELINE);
    await waitFor(() => {
      expect(a.api.calls).toHaveLength(2);
    });
    await a.api.calls[1]?.resolve(
      statusesResult(sentOf(a.api, 1).map((x) => (x === job(50) ? 'new' : 'seen'))),
    );
    await waitFor(() => {
      expect(summary()).toContain('1 new');
    });
    expect(rowOf(job(50))).toBeUndefined();
    const region = screen.getByRole('region', { name: 'Log patterns' });
    await act(async () => {
      region.scrollTop = 50 * 24;
      fireEvent.scroll(region);
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitFor(() => {
      expect(rowOf(job(50))?.querySelector('[data-pattern-new]')).not.toBeNull();
    });
    expect(rowOf(job(50))?.querySelector('[data-pattern-new]')).not.toHaveAttribute('data-late');
    // After a remount, in Care the NEW row is first: mounted with its status, it does not fade.
    await toLines(a.user);
    await toPatterns(a.user);
    await pick(a.user, /Sort/, 'Care');
    await waitFor(() => {
      expect(badges().length).toBeGreaterThan(0);
    });
    for (const b of badges()) expect(b).not.toHaveAttribute('data-late');
  });

  it('check failed: the strip and Retry; no badges until the retried batch answers', async () => {
    const clock: Clock = { t: 0 };
    const a = await mountLoaded({ frame: jobsFrame(250), seed: seeded(clock) });
    await toPatterns(a.user);
    await a.api.calls[0]?.resolve(PIPELINE);
    await waitFor(() => {
      expect(a.api.calls).toHaveLength(2);
    });
    expect(a.api.calls[1]?.req.templates).toHaveLength(200);
    await a.api.calls[1]?.resolve(
      statusesResult(sentOf(a.api, 1).map((x) => (x === job(0) ? 'new' : 'seen'))),
    );
    await waitFor(() => {
      expect(rowOf(job(0))?.querySelector('[data-pattern-new]')).not.toBeNull();
    });
    await tick(a.pager, clock, 2000);
    expect(a.api.calls).toHaveLength(3);
    expect(a.api.calls[2]?.req.templates).toHaveLength(50);
    await a.api.calls[2]?.reject(new ApiError('timeout', 'timed out'));
    const strip = await screen.findByRole('alert');
    expect(strip).toHaveAttribute('data-pattern-status');
    expect(strip).toHaveTextContent('Could not check the baseline.');
    expect(badges()).toHaveLength(0);
    await a.user.click(within(strip).getByRole('button', { name: 'Retry' }));
    // Waiting for the 2 s gap: still no badges; the strip says the check is running again.
    expect(a.api.calls).toHaveLength(3);
    expect(badges()).toHaveLength(0);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.querySelector('[data-pattern-status]')).toHaveTextContent(
      'Checking the baseline…',
    );
    await tick(a.pager, clock, 2000);
    expect(a.api.calls).toHaveLength(4);
    expect(a.api.calls[3]?.req.templates).toEqual(a.api.calls[2]?.req.templates);
    // The retry in flight: still no badges.
    expect(badges()).toHaveLength(0);
    expect(document.querySelector('[data-pattern-status]')).toHaveTextContent(
      'Checking the baseline…',
    );
    await a.api.calls[3]?.resolve(statusesResult(Array.from({ length: 50 }, () => 'seen')));
    await waitFor(() => {
      expect(rowOf(job(0))?.querySelector('[data-pattern-new]')).not.toBeNull();
    });
    expect(rowOf(job(0))?.querySelector('[data-pattern-new]')).not.toHaveAttribute('data-late');
    expect(document.querySelector('[data-pattern-status]')).toBeNull();
  });

  it('check failed, its batch evicted: Retry settles at once with no request; known badges back', async () => {
    const clock: Clock = { t: 0 };
    /** `job(from)` … `job(to − 1)`, each on `n` lines. */
    const jobs = (from: number, to: number, n: number, atMs: number): LogFrame => {
      const lines: string[] = [];
      for (let i = from; i < to; i++) for (let j = 0; j < n; j++) lines.push(job(i));
      return linesFrame(lines, atMs);
    };
    // Page 0: 50 templates of 1 line (the second batch); page 1: 200 of 2 lines (the first).
    const a = await mountLoaded({
      frame: jobs(200, 250, 1, at(12, 5)),
      cursor: 'c1',
      caps: { entries: 450 },
      seed: seeded(clock),
    });
    void a.pager.loadTail();
    await act(() =>
      a.logs.resolve(a.logs.calls.length - 1, streamsResult(jobs(0, 200, 2, at(12, 20)), 'c2')),
    );
    expect(a.pager.buffer.length).toBe(450);
    await toPatterns(a.user);
    await a.api.calls[0]?.resolve(PIPELINE);
    await waitFor(() => {
      expect(a.api.calls).toHaveLength(2);
    });
    expect(a.api.calls[1]?.req.templates).toHaveLength(200);
    await a.api.calls[1]?.resolve(
      statusesResult(sentOf(a.api, 1).map((x) => (x === job(0) ? 'new' : 'seen'))),
    );
    await waitFor(() => {
      expect(rowOf(job(0))?.querySelector('[data-pattern-new]')).not.toBeNull();
    });
    await tick(a.pager, clock, 2000);
    expect(a.api.calls).toHaveLength(3);
    expect(a.api.calls[2]?.req.templates).toEqual(
      Array.from({ length: 50 }, (_, i) => job(200 + i)),
    );
    await a.api.calls[2]?.reject(new ApiError('timeout', 'timed out'));
    const strip = await screen.findByRole('alert');
    expect(badges()).toHaveLength(0);
    // Page 2 (lines of known templates) evicts page 0: the failed batch's templates are gone.
    a.pager.protect(null);
    void a.pager.loadTail();
    await act(() =>
      a.logs.resolve(a.logs.calls.length - 1, streamsResult(jobs(1, 2, 50, at(12, 40)), null)),
    );
    expect(a.pager.buffer.headPage).toBe(1);
    await waitFor(() => {
      expect(patternRows().length).toBeGreaterThan(0);
    });
    // The error strip stays until Retry.
    expect(screen.getByRole('alert')).toBe(strip);
    expect(badges()).toHaveLength(0);
    await a.user.click(within(strip).getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(document.querySelector('[data-pattern-status]')).toBeNull();
    });
    await tick(a.pager, clock, 2000);
    expect(a.api.calls).toHaveLength(3);
    const badge = rowOf(job(0))?.querySelector('[data-pattern-new]');
    expect(badge).not.toBeNull();
    expect(badge).not.toHaveAttribute('data-late');
    expect(summary()).not.toContain('Checking the baseline…');
  });

  it('Other footer: lines of templates past the cap', async () => {
    const clock: Clock = { t: 0 };
    const a = await mountLoaded({
      frame: linesFrame([...Q, ...Q], at(12, 0, 30)),
      seed: seeded(clock, 3),
    });
    await toPatterns(a.user);
    await a.api.calls[0]?.resolve(PIPELINE);
    await waitFor(() => {
      expect(document.querySelector('[data-pattern-other]')?.textContent).toBe(
        '8 lines in other patterns',
      );
    });
    expect(patternRows()).toHaveLength(3);
  });

  it('announce: "7 patterns, 1 new" once the statuses settle', async () => {
    const a = await mountLoaded();
    const seen: string[] = [];
    const observer = new MutationObserver(() => {
      const text = document.querySelector('[data-log-patterns-live]')?.textContent ?? '';
      if (text !== '' && seen.at(-1) !== text) seen.push(text);
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    await toPatterns(a.user);
    await a.api.calls[0]?.resolve(PIPELINE);
    await waitFor(() => {
      expect(a.api.calls).toHaveLength(2);
    });
    await a.api.calls[1]?.resolve(
      statusesResult(sentOf(a.api, 1).map((x) => (x === P1 ? 'new' : 'seen'))),
    );
    await waitFor(() => {
      expect(document.querySelector('[data-log-patterns-live]')?.textContent).toBe(
        '7 patterns, 1 new',
      );
    });
    observer.disconnect();
    expect(seen).toEqual(['7 patterns, 1 new']);
  });
});

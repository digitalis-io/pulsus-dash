// unit:log-stream-dedupe (T26 §10, #372): `LogStream` in jsdom over fixture K: the shown-list
// pipeline and `DerivedLogList`, the ×n badge and its hidden text, the Dedupe section of the
// Display menu, the footer and the announcement, the minimap counts over groups, a stage change
// keeping the top row (T26-020 to T26-022, T26-024 to T26-026); #373 the Context lines section,
// the context rows around Filter lines hits with their marks and the 29 px gap row, context with
// dedupe, and clearing the filter resetting Context (T26-020, T26-023 to T26-026).
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogLevel } from '../data/logFrame';
import { TimeZoneContext } from '../state/timeZone';
import { installLayout } from '../test/fakeLayout';
import { logPos } from '../test/logScroll';
import { logFrame, streamsResult } from '../test/logFrames';
import { scriptedLogsApi } from '../test/scriptedLogsApi';
import { DERIVED_ROWS, derivedNotes } from './derived';
import { LogPager, type LogPagerInput } from './logPager';
import { LogStream, type LogStreamHandle, type LogStreamProps } from './LogStream';

const input: LogPagerInput = {
  tenant: 'demo',
  query: '{app="x"}',
  fromMs: 1767225600000,
  toMs: 1767229200000,
  widthPx: 800,
  direction: 'backward',
};

/** Fixture K (T26 §10). */
const K_LINES = [
  'GET /a 200 12ms',
  'GET /a 200 12ms',
  'GET /a 200 15ms',
  'GET /b 404 3ms',
  'GET /b 404 3ms',
  'GET /b 404 3ms',
  'user=alice logged in',
  'user=bob logged in',
  'GET /a 200 12ms',
  'GET /a 200 12ms',
];
const K_LEVELS: readonly LogLevel[] = K_LINES.map((_, i) =>
  i === 4 || i === 5 ? 'error' : 'info',
);

let restore: () => void = () => undefined;
beforeEach(() => {
  restore = installLayout({ width: 800, height: 400, strip: 200 });
});
afterEach(() => {
  restore();
});

/** `n` rows: line i is `lineOf(i)`, level `levelOf(i)` (default fixture K repeated). */
interface Rows {
  readonly n: number;
  readonly lineOf: (i: number) => string;
  readonly levelOf?: (i: number) => LogLevel;
}
const K_ROWS: Rows = {
  n: 10,
  lineOf: (i) => K_LINES[i % 10] ?? '',
  levelOf: (i) => K_LEVELS[i % 10] ?? 'info',
};

const handle = createRef<LogStreamHandle>();

async function mount(p: Partial<LogStreamProps> = {}, shape: Rows = K_ROWS) {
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
    ref: handle,
    ...p,
  };
  const ui = (q: Partial<LogStreamProps>) => (
    <TimeZoneContext.Provider value="UTC">
      <LogStream {...props} {...q} />
    </TimeZoneContext.Provider>
  );
  const r = render(ui({}));
  const rows = Array.from({ length: shape.n }, (_, i) => ({
    ts: 1767229100000000000n - BigInt(i) * 1_000_000n,
    level: shape.levelOf?.(i) ?? 'info',
    line: shape.lineOf(i),
  }));
  await act(() => api.resolve(0, streamsResult(logFrame(rows), null)));
  return {
    ...r,
    pager,
    rerenderWith: (q: Partial<LogStreamProps>) => {
      r.rerender(ui(q));
    },
  };
}

const derived = (): HTMLElement | null => document.querySelector('[data-log-derived]');
const derivedRows = (): HTMLElement[] => [
  ...(derived()?.querySelectorAll<HTMLElement>('[data-log-row]') ?? []),
];
const ordsOf = (rows: HTMLElement[]): number[] => rows.map((r) => Number(r.dataset['ord']));
const footer = (): string | null | undefined =>
  document.querySelector('[data-log-derived-footer] [data-log-derived-note]')?.textContent;
const live = (): string | null | undefined =>
  document.querySelector('[data-log-filter-live]')?.textContent;

const searchbox = (): HTMLInputElement =>
  screen.getByRole<HTMLInputElement>('searchbox', { name: 'Filter lines' });
const derivedScroller = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[data-log-scroller="derived"]');
/** Moves the shown list (the derived list while a stage is set) to `px` from its first row. */
async function scrollDerived(px: number): Promise<void> {
  await act(async () => {
    handle.current?.scrollBy(-1e12);
    handle.current?.scrollBy(px);
    await new Promise((r) => setTimeout(r, 0));
  });
}
/** A list's position (#379: no `scrollTop`). */
const posOf = (el: Element | null | undefined) => logPos(el ?? null);
const row = (index: number) => ({ index, offset: 0 });
const ROW = 24;
/** A row's top in the row layer (#379: each row's CSSOM `top`). */
const translateY = (el: HTMLElement | undefined): number => parseFloat(el?.style.top ?? 'NaN');
const rowOf = (ord: number): HTMLElement | undefined =>
  derivedRows().find((r) => r.dataset['ord'] === String(ord));

/** Display › Context lines: the section's items. */
async function contextItems(): Promise<HTMLElement[]> {
  fireEvent.click(screen.getByRole('button', { name: 'Display' }));
  const menu = await screen.findByRole('menu');
  const group = within(menu).getByRole('group', { name: 'Context lines' });
  return within(group).getAllByRole('menuitemradio');
}

/** Display › Context lines › `label`. */
async function pickContext(label: string): Promise<void> {
  const item = (await contextItems()).find((i) => i.textContent.startsWith(label));
  expect(item, `Context ${label}`).toBeDefined();
  fireEvent.click(item ?? document.body);
}

describe('unit:log-stream-dedupe', () => {
  it('DS1 Exact folds fixture K into 7 rows with ×2 badges at ordinals 0, 4 and 8', async () => {
    await mount({ dedupe: 'exact' });
    await waitFor(() => {
      expect(ordsOf(derivedRows())).toEqual([0, 2, 3, 4, 6, 7, 8]);
    });
    // The unfiltered list stays mounted, hidden and inert, under the derived list.
    expect(document.querySelector('[data-log-scroller=""]')).toHaveAttribute('inert');
    const badged = derivedRows().filter((r) => r.querySelector('[data-log-dupes]') !== null);
    expect(ordsOf(badged)).toEqual([0, 4, 8]);
    for (const r of badged) {
      const badge = r.querySelector('[data-log-dupes]');
      expect(badge?.textContent).toBe('×2');
      expect(badge).toHaveAttribute('aria-hidden', 'true');
      expect(r.textContent).toContain('2 identical lines');
      // The badge follows the timestamp.
      expect(badge?.previousElementSibling?.textContent).toMatch(/^2026-01-01 /);
    }
    expect(footer()).toBe('3 duplicate lines hidden');
    // Busy while a stage scans; done here.
    expect(derived()?.querySelector('[role="list"]')).toHaveAttribute('aria-busy', 'false');
    await waitFor(() => {
      expect(live()).toBe('7 rows for 10 loaded lines');
    });
  });

  it('DS2 Numbers and Signature: 6 and 4 rows, "similar lines"; an error group stays apart', async () => {
    const r = await mount({ dedupe: 'numbers' });
    await waitFor(() => {
      expect(ordsOf(derivedRows())).toEqual([0, 3, 4, 6, 7, 8]);
    });
    const first = derivedRows()[0];
    expect(first?.querySelector('[data-log-dupes]')?.textContent).toBe('×3');
    expect(first?.textContent).toContain('3 similar lines');
    r.rerenderWith({ dedupe: 'signature' });
    await waitFor(() => {
      expect(ordsOf(derivedRows())).toEqual([0, 4, 6, 8]);
    });
    expect(derivedRows().map((x) => x.dataset['level'])).toEqual(['info', 'error', 'info', 'info']);
    expect(derivedRows()[0]?.querySelector('[data-log-dupes]')?.textContent).toBe('×4');
    expect(footer()).toBe('6 duplicate lines hidden');
    // Off: the unfiltered list again.
    r.rerenderWith({ dedupe: 'off' });
    expect(derived()).toBeNull();
    expect(document.querySelector('[data-log-scroller=""]')).not.toHaveAttribute('inert');
  });

  it('DS3 the Dedupe section: Off, Exact, Numbers, Signature as a single choice', async () => {
    const onDedupeChange = vi.fn();
    await mount({ onDedupeChange });
    fireEvent.click(screen.getByRole('button', { name: 'Display' }));
    const menu = await screen.findByRole('menu');
    const group = within(menu).getByRole('group', { name: 'Dedupe' });
    const items = within(group).getAllByRole('menuitemradio');
    expect(items.map((i) => i.textContent)).toEqual(['Off', 'Exact', 'Numbers', 'Signature']);
    expect(items.map((i) => i.getAttribute('aria-checked'))).toEqual([
      'true',
      'false',
      'false',
      'false',
    ]);
    fireEvent.click(items[3] ?? document.body);
    expect(onDedupeChange).toHaveBeenCalledWith('signature');
  });

  it('DS4 with Filter lines the dedupe stage runs over the matches', async () => {
    await mount({ dedupe: 'exact' });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter lines' }), {
      target: { value: '12ms' },
    });
    // The matches 0, 1, 8 and 9 are consecutive in the filtered list: one group of 4.
    await waitFor(() => {
      expect(ordsOf(derivedRows())).toEqual([0]);
    });
    expect(derivedRows()[0]?.querySelector('[data-log-dupes]')?.textContent).toBe('×4');
    expect(footer()).toBe('3 duplicate lines hidden');
    // The filter's count stays the matches.
    expect(document.querySelector('[data-log-filter-count]')?.textContent).toBe('4 of 10');
  });

  it('DS5 the minimap and the error buttons map the groups: Next error goes to the error group', async () => {
    await mount({ dedupe: 'exact', onMinimapChange: vi.fn() });
    await waitFor(() => {
      expect(derivedRows()).toHaveLength(7);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Next error' }));
    // The group at ordinal 4 is row 3 and stands for 2 errors: the first of 2.
    await waitFor(() => {
      expect(live()).toMatch(/^Error 1 of 2 loaded lines, /);
    });
  });

  it('DS6 a group inspects as its first row', async () => {
    const onInspect = vi.fn();
    await mount({ dedupe: 'exact', onInspect });
    await waitFor(() => {
      expect(derivedRows()).toHaveLength(7);
    });
    const four = derivedRows().find((r) => r.dataset['ord'] === '4');
    fireEvent.click(four ?? document.body);
    expect(onInspect.mock.calls[0]?.[0]).toMatchObject({ line: 'GET /b 404 3ms', level: 'error' });
  });

  it('DS7 the footer notes: scanning, hidden, none and the cap (T26-020, T26-022)', () => {
    expect(DERIVED_ROWS).toBe(1_000_000);
    const base = {
      filter: false,
      context: false,
      dedupe: true,
      complete: true,
      capped: false,
      hidden: 0,
      matches: 5,
      text: '',
    };
    expect(derivedNotes({ ...base, complete: false })).toEqual(['Deduplicating…']);
    expect(derivedNotes({ ...base, hidden: 1234 })).toEqual(['1,234 duplicate lines hidden']);
    expect(derivedNotes(base)).toEqual([]);
    expect(derivedNotes({ ...base, capped: true, hidden: 750_000 })).toEqual([
      '750,000 duplicate lines hidden',
      'Showing the first 1,000,000 rows. Turn dedupe off to see the rest.',
    ]);
    expect(derivedNotes({ ...base, filter: true, capped: true, hidden: 3 })).toEqual([
      '3 duplicate lines hidden',
      'Showing the first 1,000,000 rows.',
    ]);
    expect(derivedNotes({ ...base, filter: true, matches: 0, text: 'x' })).toEqual([
      'No loaded lines match “x”',
    ]);
    // Filter lines alone keeps its notes (#288).
    const f = { ...base, filter: true, dedupe: false };
    expect(derivedNotes({ ...f, complete: false })).toEqual(['Filtering…']);
    expect(derivedNotes({ ...f, capped: true })).toEqual([
      'Showing the first 1,000,000 matches. Narrow the filter to see the rest.',
    ]);
    // With context the rows are not all matches (#373).
    expect(derivedNotes({ ...f, context: true, capped: true })).toEqual([
      'Showing the first 1,000,000 rows.',
    ]);
  });

  it('DS8 Context lines are disabled until the filter has text, with "Filter lines first"', async () => {
    await mount({ onDedupeChange: vi.fn() });
    let items = await contextItems();
    expect(items.map((i) => i.textContent.replace('Filter lines first', ''))).toEqual([
      'None',
      '2',
      '5',
      '10',
    ]);
    for (const i of items) {
      expect(i).toHaveAttribute('aria-disabled', 'true');
      expect(i).toHaveAccessibleDescription('Filter lines first');
    }
    expect(items[0]).toHaveAttribute('aria-checked', 'true');
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('menu')).toBeNull();
    });
    fireEvent.change(searchbox(), { target: { value: '12ms' } });
    items = await contextItems();
    for (const i of items) expect(i).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('DS9 filter 12ms with Context 2: runs 0–3 and 6–9, row 6 after a 29 px gap of 2, the count the hits', async () => {
    await mount({ onDedupeChange: vi.fn() });
    fireEvent.change(searchbox(), { target: { value: '12ms' } });
    await waitFor(() => {
      expect(ordsOf(derivedRows())).toEqual([0, 1, 8, 9]);
    });
    await pickContext('2');
    await waitFor(() => {
      expect(ordsOf(derivedRows())).toEqual([0, 1, 2, 3, 6, 7, 8, 9]);
    });
    expect(document.querySelector('[data-log-filter-count]')?.textContent).toBe('4 of 10');
    // aria-setsize counts the shown rows.
    expect(rowOf(0)).toHaveAttribute('aria-setsize', '8');
    // The gap: on row 6 only, its hidden text, 24 + 1 + 4 = 29 px before the next row.
    const gapped = derivedRows().filter((r) => r.hasAttribute('data-log-gap'));
    expect(ordsOf(gapped)).toEqual([6]);
    expect(rowOf(6)?.textContent).toContain('2 lines skipped');
    expect(translateY(rowOf(6)) - translateY(rowOf(3))).toBe(24);
    expect(translateY(rowOf(7)) - translateY(rowOf(6))).toBe(29);
    // Hits carry the bar's mark and the hidden "match"; context rows are muted.
    const marked = derivedRows().filter((r) => r.hasAttribute('data-log-hit'));
    expect(ordsOf(marked)).toEqual([0, 1, 8, 9]);
    for (const r of marked) expect(r.textContent).toContain('match');
    for (const o of [2, 3, 6, 7]) {
      const r = rowOf(o);
      expect(r).toHaveAttribute('data-log-context');
      expect(r?.textContent).not.toContain('match');
      expect(r?.querySelector('[data-log-line]')?.className).toMatch(/muted/);
    }
    expect(rowOf(0)?.querySelector('[data-log-line]')?.className).not.toMatch(/muted/);
  });

  it('DS10 context then dedupe (Exact): rows 0×2 (hit), 2, 3, 6, 7, 8×2 (hit)', async () => {
    const r = await mount({ onDedupeChange: vi.fn() });
    fireEvent.change(searchbox(), { target: { value: '12ms' } });
    await pickContext('2');
    await waitFor(() => {
      expect(derivedRows()).toHaveLength(8);
    });
    r.rerenderWith({ dedupe: 'exact' });
    await waitFor(() => {
      expect(ordsOf(derivedRows())).toEqual([0, 2, 3, 6, 7, 8]);
    });
    expect(rowOf(0)?.querySelector('[data-log-dupes]')?.textContent).toBe('×2');
    expect(rowOf(8)?.querySelector('[data-log-dupes]')?.textContent).toBe('×2');
    expect(ordsOf(derivedRows().filter((x) => x.hasAttribute('data-log-hit')))).toEqual([0, 8]);
    expect(rowOf(6)).toHaveAttribute('data-log-gap');
  });

  it('DS11 badge and marks: Exact, filter 404 with Context 2', async () => {
    await mount({ dedupe: 'exact', onDedupeChange: vi.fn() });
    await waitFor(() => {
      expect(derivedRows()).toHaveLength(7);
    });
    fireEvent.change(searchbox(), { target: { value: '404' } });
    await pickContext('2');
    // Hits 3 (info), 4–5 (error, one group); context 1, 2, 6 and 7.
    await waitFor(() => {
      expect(ordsOf(derivedRows())).toEqual([1, 2, 3, 4, 6, 7]);
    });
    expect(ordsOf(derivedRows().filter((x) => x.hasAttribute('data-log-hit')))).toEqual([3, 4]);
    expect(rowOf(4)?.querySelector('[data-log-dupes]')?.textContent).toBe('×2');
    expect(rowOf(4)?.textContent).toContain('2 identical lines');
    expect(rowOf(1)).toHaveAttribute('data-log-gap');
    expect(rowOf(1)?.textContent).toContain('1 line skipped');
  });

  it('DS12 clearing the filter (button or Esc) returns Context to None and the unfiltered list', async () => {
    await mount({ onDedupeChange: vi.fn() });
    const main = document.querySelector<HTMLElement>('[data-log-scroller=""]');
    const top = posOf(main);
    for (const clear of ['button', 'escape'] as const) {
      fireEvent.change(searchbox(), { target: { value: '12ms' } });
      await pickContext('5');
      await waitFor(() => {
        expect(derivedRows()).toHaveLength(10);
      });
      if (clear === 'button') fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }));
      else fireEvent.keyDown(searchbox(), { key: 'Escape' });
      expect(searchbox().value).toBe('');
      expect(derived()).toBeNull();
      expect(main).not.toHaveAttribute('inert');
      expect(posOf(main)).toEqual(top);
      const items = await contextItems();
      expect(items[0]).toHaveAttribute('aria-checked', 'true');
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      await waitFor(() => {
        expect(screen.queryByRole('menu')).toBeNull();
      });
      // The filter again: the hits alone, without context.
      fireEvent.change(searchbox(), { target: { value: '12ms' } });
      await waitFor(() => {
        expect(ordsOf(derivedRows())).toEqual([0, 1, 8, 9]);
      });
      fireEvent.change(searchbox(), { target: { value: '' } });
    }
  });

  it('DS13 clearing the filter with dedupe on returns to the deduplicated list at its position', async () => {
    // 200 rows of fixture K under Exact: groups of every cycle, then the list from row 40.
    await mount({ dedupe: 'exact', onDedupeChange: vi.fn() }, { ...K_ROWS, n: 200 });
    for (const clear of ['button', 'escape'] as const) {
      await waitFor(() => {
        expect(derivedRows().length).toBeGreaterThan(0);
      });
      await scrollDerived(40 * ROW);
      const top = posOf(derivedScroller());
      expect(top).toEqual(row(40));
      fireEvent.change(searchbox(), { target: { value: '12ms' } });
      await waitFor(() => {
        expect(document.querySelector('[data-log-filtered]')).not.toBeNull();
      });
      await waitFor(() => {
        expect(posOf(derivedScroller())).toEqual(row(0));
      });
      if (clear === 'button') fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }));
      else fireEvent.keyDown(searchbox(), { key: 'Escape' });
      expect(searchbox().value).toBe('');
      await waitFor(() => {
        expect(document.querySelector('[data-log-filtered]')).toBeNull();
      });
      await waitFor(() => {
        expect(posOf(derivedScroller())).toEqual(top);
      });
      await scrollDerived(0);
    }
  });

  it('DS14 a stage change keeps the dedupe group that holds the top row (ordinals not contiguous)', async () => {
    // Lines by i % 4: "hit a", "other", "hit a", "hit b". Filter "hit": ordinals 0, 2, 3, 4, 6, 7, …
    // Exact folds 4m and 4m + 2 (not contiguous in the held lines) into one group.
    const lineOf = (i: number): string => ['hit a', 'other', 'hit a', 'hit b'][i % 4] ?? '';
    const r = await mount({ onDedupeChange: vi.fn() }, { n: 400, lineOf });
    fireEvent.change(searchbox(), { target: { value: 'hit' } });
    await waitFor(() => {
      expect(document.querySelector('[data-log-filter-count]')?.textContent).toBe('300 of 400');
    });
    // Ordinal 82 (= 4 × 20 + 2) is match 61: at the top.
    await scrollDerived(61 * ROW);
    await waitFor(() => {
      expect(derivedRows().some((x) => x.dataset['ord'] === '82')).toBe(true);
    });
    r.rerenderWith({ dedupe: 'exact' });
    // Its group starts at ordinal 80, row 40 of the groups (two per 4 ordinals).
    await waitFor(() => {
      expect(posOf(derivedScroller())).toEqual(row(40));
    });
    await waitFor(() => {
      expect(rowOf(80)?.querySelector('[data-log-dupes]')?.textContent).toBe('×2');
    });
  });

  /** The derived list's row at its scroll top: its ordinal. */
  const derivedTop = (): number | undefined => {
    const top = posOf(derivedScroller());
    const r = derivedRows().find((x) => Number(x.dataset['index']) === top.index);
    return r === undefined ? undefined : Number(r.dataset['ord']);
  };
  /** The unfiltered list's top row (the minimap's box: shown row = ordinal here). */
  const plainTop = (): number =>
    Number(document.querySelector<HTMLElement>('[data-log-minimap-box]')?.dataset['top']);

  it('DS15 dedupe on, scroll, filter, dedupe Off, clear: the unfiltered list is back at the saved row', async () => {
    const r = await mount({ dedupe: 'exact' }, { ...K_ROWS, n: 200 });
    await waitFor(() => {
      expect(derivedRows().length).toBeGreaterThan(0);
    });
    await scrollDerived(40 * ROW);
    await waitFor(() => {
      expect(derivedTop()).toBeDefined();
    });
    const saved = derivedTop() ?? -1;
    expect(saved).toBeGreaterThan(40);
    fireEvent.change(searchbox(), { target: { value: '12ms' } });
    await waitFor(() => {
      expect(document.querySelector('[data-log-filtered]')).not.toBeNull();
    });
    r.rerenderWith({ dedupe: 'off' });
    await waitFor(() => {
      expect(derivedRows().length).toBeGreaterThan(1);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }));
    await waitFor(() => {
      expect(derived()).toBeNull();
    });
    // The unfiltered list is at the saved row (row = ordinal here).
    await waitFor(() => {
      expect(posOf(document.querySelector('[data-log-scroller=""]'))).toEqual(row(saved));
    });
  });

  it('DS16 dedupe Off, scroll, filter, dedupe on, clear: the deduplicated list shows the group holding the saved row', async () => {
    const r = await mount({}, { ...K_ROWS, n: 200 });
    const main = document.querySelector<HTMLElement>('[data-log-scroller=""]');
    expect(main).not.toBeNull();
    await scrollDerived(40 * ROW);
    await waitFor(() => {
      expect(plainTop()).toBe(40);
    });
    fireEvent.change(searchbox(), { target: { value: '12ms' } });
    await waitFor(() => {
      expect(document.querySelector('[data-log-filtered]')).not.toBeNull();
    });
    r.rerenderWith({ dedupe: 'exact' });
    await waitFor(() => {
      expect(derivedRows().length).toBeGreaterThan(0);
    });
    fireEvent.keyDown(searchbox(), { key: 'Escape' });
    expect(searchbox().value).toBe('');
    // Ordinal 40 folds into the group 38–41 (12ms lines of two cycles).
    await waitFor(() => {
      expect(document.querySelector('[data-log-filtered]')).toBeNull();
    });
    await waitFor(() => {
      expect(derivedTop()).toBe(38);
    });
    expect(rowOf(38)?.querySelector('[data-log-dupes]')?.textContent).toBe('×4');
  });

  it('DS17 initialFilter 12ms with Context 2: the list starts filtered with its context (#729)', async () => {
    await mount({ onDedupeChange: vi.fn(), initialFilter: { text: '12ms', context: 2 } });
    await waitFor(() => {
      expect(ordsOf(derivedRows())).toEqual([0, 1, 2, 3, 6, 7, 8, 9]);
    });
    expect(searchbox().value).toBe('12ms');
    expect(ordsOf(derivedRows().filter((r) => r.hasAttribute('data-log-gap')))).toEqual([6]);
    const two = (await contextItems()).find((i) => i.textContent.startsWith('2'));
    expect(two).toHaveAttribute('aria-checked', 'true');
    // Still the list's own state: clearing the filter returns Context to None. Escape closes the menu
    // only from inside it, and the focus arrives there after the menu is shown.
    await waitFor(() => {
      expect(screen.getByRole('menu').contains(document.activeElement)).toBe(true);
    });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    fireEvent.change(searchbox(), { target: { value: '' } });
    await waitFor(() => {
      expect(derived()).toBeNull();
    });
    const none = (await contextItems()).find((i) => i.textContent.startsWith('None'));
    expect(none).toHaveAttribute('aria-checked', 'true');
  });

  it('DS18 initialFilter without text keeps Context None and the unfiltered list (#729)', async () => {
    await mount({ onDedupeChange: vi.fn(), initialFilter: { text: '', context: 5 } });
    expect(derived()).toBeNull();
    expect(searchbox().value).toBe('');
    const none = (await contextItems()).find((i) => i.textContent.startsWith('None'));
    expect(none).toHaveAttribute('aria-checked', 'true');
  });
});

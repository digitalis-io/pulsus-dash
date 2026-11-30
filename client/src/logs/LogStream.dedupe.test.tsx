// unit:log-stream-dedupe (T26 §10, #372): `LogStream` in jsdom over fixture K: the shown-list
// pipeline and `DerivedLogList`, the ×n badge and its hidden text, the Dedupe section of the
// Display menu, the footer and the announcement, the minimap counts over groups, a stage change
// keeping the top row (T26-020 to T26-022, T26-024 to T26-026).
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogLevel } from '../data/logFrame';
import { TimeZoneContext } from '../state/timeZone';
import { installLayout } from '../test/fakeLayout';
import { logFrame, streamsResult } from '../test/logFrames';
import { scriptedLogsApi } from '../test/scriptedLogsApi';
import { DERIVED_ROWS, derivedNotes } from './derived';
import { LogPager, type LogPagerInput } from './logPager';
import { LogStream, type LogStreamProps } from './LogStream';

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

async function mount(p: Partial<LogStreamProps> = {}) {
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
    ...p,
  };
  const ui = (q: Partial<LogStreamProps>) => (
    <TimeZoneContext.Provider value="UTC">
      <LogStream {...props} {...q} />
    </TimeZoneContext.Provider>
  );
  const r = render(ui({}));
  const rows = K_LINES.map((line, i) => ({
    ts: 1767229100000000000n - BigInt(i) * 1_000_000n,
    level: K_LEVELS[i] ?? 'info',
    line,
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
    expect(DERIVED_ROWS).toBe(100_000);
    const base = {
      filter: false,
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
      'Showing the first 100,000 rows. Turn dedupe off to see the rest.',
    ]);
    expect(derivedNotes({ ...base, filter: true, capped: true, hidden: 3 })).toEqual([
      '3 duplicate lines hidden',
      'Showing the first 100,000 rows.',
    ]);
    expect(derivedNotes({ ...base, filter: true, matches: 0, text: 'x' })).toEqual([
      'No loaded lines match “x”',
    ]);
    // Filter lines alone keeps its notes (#288).
    const f = { ...base, filter: true, dedupe: false };
    expect(derivedNotes({ ...f, complete: false })).toEqual(['Filtering…']);
    expect(derivedNotes({ ...f, capped: true })).toEqual([
      'Showing the first 100,000 matches. Narrow the filter to see the rest.',
    ]);
  });
});

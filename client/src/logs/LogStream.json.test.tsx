// unit:log-stream-json (T26 §10, #369, #370): `LogStream` in jsdom over fixture J: the disclosure
// slot, open and close without inspect, the exact unmeasured height, EXPAND_MAX, the tree keys and
// roles (T26-007, T26-008); Prettify JSON and the Display menu's items (T26-009, T26-010).
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogLevel } from '../data/logFrame';
import { TimeZoneContext } from '../state/timeZone';
import { size } from '../styles/tokens';
import { installLayout } from '../test/fakeLayout';
import { logFrame, streamsResult } from '../test/logFrames';
import { scriptedLogsApi } from '../test/scriptedLogsApi';
import { expandOf } from './expand';
import { LogPager, type LogPagerInput } from './logPager';
import { LogStream, type LogStreamProps } from './LogStream';
import { EXPAND_MAX } from './structured';

const ROW = size['log-row'];
const NODE = size['log-tree-row'];

const input: LogPagerInput = {
  tenant: 'demo',
  query: '{app="x"}',
  fromMs: 1767225600000,
  toMs: 1767229200000,
  widthPx: 800,
  direction: 'backward',
};

/** Fixture J (T26 §10): 10 rows; rows 0–2 JSON, `[]` and logfmt, the rest plain. */
const LEVELS: readonly LogLevel[] = [
  'info',
  'error',
  'info',
  'info',
  'critical',
  'info',
  'warn',
  'info',
  'info',
  'error',
];
const J0 = '{"a":1,"b":{"c":[1,2.50,{}]},"d":"x\\u00e9","e":12345678901234567890}';
const LINES = [J0, '[]', 'level=info msg="a b" n=3'];
const lineOf = (i: number): string => LINES[i] ?? `plain line ${String(i)}`;

let restore: () => void = () => undefined;
beforeEach(() => {
  restore = installLayout({ width: 800, height: 400 });
});
afterEach(() => {
  restore();
});

async function mount(
  p: Partial<LogStreamProps> = {},
  n = 10,
  line: (i: number) => string = lineOf,
) {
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
  const rows = Array.from({ length: n }, (_, i) => ({
    ts: 1767229100000000000n - BigInt(i) * 1_000_000n,
    level: LEVELS[i % 10] ?? 'info',
    line: line(i),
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

const row = (ord: number): HTMLElement => {
  const el = document.querySelector<HTMLElement>(`[data-log-row][data-ord="${String(ord)}"]`);
  if (el === null) throw new Error(`no row ${String(ord)}`);
  return el;
};
const disclosure = (ord: number): HTMLElement | null =>
  row(ord).querySelector<HTMLElement>('[data-log-disclosure]');
const treeOf = (ord: number): HTMLElement => within(row(ord)).getByRole('tree');
const nodes = (ord: number): HTMLElement[] => within(treeOf(ord)).getAllByRole('treeitem');
const key = (el: Element, k: string) => fireEvent.keyDown(el, { key: k });
const focused = (): Element | null => document.activeElement;
/** A row's top in the row layer (#379: each row's CSSOM `top`). */
const translateY = (el: HTMLElement): number => parseFloat(el.style.top);

describe('unit:log-stream-json', () => {
  it('S1 every row has the slot; the disclosure only on rows 0 and 2', async () => {
    await mount();
    for (let o = 0; o < 10; o += 1) {
      expect(row(o).querySelector('[data-log-disclosure-slot]'), `row ${String(o)}`).not.toBeNull();
    }
    expect(
      [...document.querySelectorAll<HTMLElement>('[data-log-disclosure]')].map((b) =>
        Number(b.closest<HTMLElement>('[data-log-row]')?.dataset['ord']),
      ),
    ).toEqual([0, 2]);
    const b = disclosure(0);
    expect(b).toHaveAccessibleName('Expand line');
    expect(b).toHaveAttribute('aria-expanded', 'false');
    // The slot follows the level tag and comes before the timestamp.
    const slot = row(0).querySelector('[data-log-disclosure-slot]');
    expect(slot?.previousElementSibling?.querySelector('[data-log-glyph]')).not.toBeNull();
  });

  it('S2 a press opens the tree without inspecting; the height is exact and unmeasured', async () => {
    const onInspect = vi.fn();
    await mount({ onInspect });
    const b = disclosure(0);
    if (b === null) throw new Error('no disclosure');
    fireEvent.click(b);
    expect(onInspect).not.toHaveBeenCalled();
    expect(disclosure(0)).toHaveAttribute('aria-expanded', 'true');
    expect(disclosure(0)).toHaveAccessibleName('Collapse line');
    expect(treeOf(0)).toHaveAccessibleName('Fields of the line at 2026-01-01 00:58:20.000');
    const n = nodes(0);
    expect(n.map((e) => e.textContent)).toEqual([
      'a: 1',
      'b: {…} 1 key',
      'd: "xé"',
      'e: 12345678901234567890',
    ]);
    expect(n.map((e) => e.getAttribute('aria-level'))).toEqual(['1', '1', '1', '1']);
    expect(n.map((e) => e.getAttribute('aria-setsize'))).toEqual(['4', '4', '4', '4']);
    expect(n.map((e) => e.getAttribute('aria-posinset'))).toEqual(['1', '2', '3', '4']);
    expect(n[1]).toHaveAttribute('aria-expanded', 'false');
    expect(n[0]).not.toHaveAttribute('aria-expanded');
    // 24 + 20 × 4 + 4 = 108 px, set by the list (jsdom measures every element as 0 px).
    expect(ROW + NODE * 4 + 4).toBe(108);
    expect(row(0).style.height).toBe('108px');
    expect(translateY(row(1)) - translateY(row(0))).toBe(108);
    expect(translateY(row(2)) - translateY(row(1))).toBe(ROW);
    // A press on the open disclosure closes it, again without inspecting.
    fireEvent.click(disclosure(0) ?? document.body);
    expect(onInspect).not.toHaveBeenCalled();
    expect(within(row(0)).queryByRole('tree')).toBeNull();
    expect(translateY(row(1)) - translateY(row(0))).toBe(ROW);
    // A click on a tree node does not inspect either.
    fireEvent.click(disclosure(0) ?? document.body);
    fireEvent.click(nodes(0)[0] ?? document.body);
    expect(onInspect).not.toHaveBeenCalled();
  });

  it('S3 with wrap the open row is measured, not set', async () => {
    await mount({ wrap: true });
    fireEvent.click(disclosure(0) ?? document.body);
    expect(nodes(0)).toHaveLength(4);
    expect(row(0).style.height).toBe('');
  });

  it('S4 rows focus without an Inspector host; → opens, → enters, ← closes', async () => {
    await mount();
    const sc = document.querySelector<HTMLElement>('[data-log-scroller]');
    if (sc === null) throw new Error('no scroller');
    act(() => {
      sc.focus();
    });
    key(sc, 'Enter');
    expect(focused()).toBe(row(0));
    key(row(0), 'ArrowDown');
    expect(focused()).toBe(row(1));
    // → on a plain row does nothing; Enter and Space do not inspect (there is no host).
    key(row(1), 'ArrowRight');
    expect(within(row(1)).queryByRole('tree')).toBeNull();
    key(row(1), 'ArrowUp');
    expect(focused()).toBe(row(0));
    key(row(0), 'ArrowRight');
    expect(disclosure(0)).toHaveAttribute('aria-expanded', 'true');
    expect(focused()).toBe(row(0));
    key(row(0), 'ArrowRight');
    expect(focused()).toBe(nodes(0)[0]);
    act(() => {
      row(0).focus();
    });
    key(row(0), 'ArrowLeft');
    expect(within(row(0)).queryByRole('tree')).toBeNull();
    expect(focused()).toBe(row(0));
  });

  it('S5 tree keys: ↑ ↓ Home End, → opens and enters, ← closes and goes up, Esc back', async () => {
    await mount();
    act(() => {
      row(0).focus();
    });
    key(row(0), 'ArrowRight');
    key(row(0), 'ArrowRight');
    expect(focused()).toBe(nodes(0)[0]);
    key(focused() ?? document.body, 'ArrowDown');
    expect(focused()).toBe(nodes(0)[1]);
    // → on a closed container opens it; → again enters it.
    key(focused() ?? document.body, 'ArrowRight');
    expect(nodes(0)[1]).toHaveAttribute('aria-expanded', 'true');
    expect(nodes(0).map((e) => e.getAttribute('aria-level'))).toEqual(['1', '1', '2', '1', '1']);
    expect(row(0).style.height).toBe(`${String(ROW + NODE * 5 + 4)}px`);
    key(focused() ?? document.body, 'ArrowRight');
    expect(focused()).toBe(nodes(0)[2]);
    expect(nodes(0)[2]?.textContent).toBe('c: […] 3 items');
    // ← on a closed child goes to its parent; ← on the open parent closes it.
    key(focused() ?? document.body, 'ArrowLeft');
    expect(focused()).toBe(nodes(0)[1]);
    key(focused() ?? document.body, 'ArrowLeft');
    expect(nodes(0)[1]).toHaveAttribute('aria-expanded', 'false');
    expect(nodes(0)).toHaveLength(4);
    key(focused() ?? document.body, 'End');
    expect(focused()).toBe(nodes(0)[3]);
    // ↓ at the last node stays in the tree: keys there never move the list's row focus.
    key(focused() ?? document.body, 'ArrowDown');
    expect(focused()).toBe(nodes(0)[3]);
    key(focused() ?? document.body, 'Home');
    expect(focused()).toBe(nodes(0)[0]);
    // ← on a closed top-level node returns to the row.
    key(focused() ?? document.body, 'ArrowLeft');
    expect(focused()).toBe(row(0));
    key(row(0), 'ArrowRight');
    const first = nodes(0)[0];
    if (first === undefined) throw new Error('no node');
    // Esc returns to the row and is not left to the page's Esc ladder.
    const esc = fireEvent.keyDown(first, { key: 'Escape' });
    expect(esc).toBe(false);
    expect(focused()).toBe(row(0));
  });

  it('S6 Enter on Show more shows the next page; a press on a container opens it', async () => {
    const big = JSON.stringify({ k: Array.from({ length: 450 }, (_, i) => i), o: { p: 1 } });
    await mount({}, 3, (i) => (i === 0 ? big : lineOf(i)));
    fireEvent.click(disclosure(0) ?? document.body);
    const k = nodes(0)[0];
    if (k === undefined) throw new Error('no k');
    fireEvent.click(k);
    expect(k).toHaveAttribute('aria-expanded', 'true');
    expect(nodes(0)).toHaveLength(1 + 200 + 1 + 1);
    const more = nodes(0)[201];
    expect(more?.textContent).toBe('Show 200 more (of 450)');
    // At most 100 node rows are counted in the row's height; the tree scrolls beyond.
    expect(row(0).style.height).toBe(`${String(ROW + NODE * 100 + 4)}px`);
    act(() => {
      more?.focus();
    });
    key(more ?? document.body, 'Enter');
    expect(nodes(0)).toHaveLength(1 + 400 + 1 + 1);
    expect(nodes(0)[401]?.textContent).toBe('Show 50 more (of 450)');
    expect(focused()).toBe(nodes(0)[201]);
  });

  it('S7 the 51st open row closes the least recently opened', async () => {
    const { pager } = await mount({}, 200, (i) => (i === 2 ? (LINES[2] ?? '') : J0));
    fireEvent.click(disclosure(0) ?? document.body);
    const x = expandOf(pager);
    act(() => {
      for (let o = 100; o < 100 + EXPAND_MAX - 1; o += 1) x.setRow(o, true);
    });
    expect(x.openCount).toBe(EXPAND_MAX);
    expect(disclosure(0)).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(disclosure(2) ?? document.body);
    expect(disclosure(2)).toHaveAttribute('aria-expanded', 'true');
    expect(disclosure(0)).toHaveAttribute('aria-expanded', 'false');
    expect(row(0).style.height).toBe('');
    expect(translateY(row(1)) - translateY(row(0))).toBe(ROW);
    expect(x.openCount).toBe(EXPAND_MAX);
  });

  it('S8 the open state is the pager’s: the filtered list shows the same open row', async () => {
    await mount();
    fireEvent.click(disclosure(2) ?? document.body);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter lines' }), {
      target: { value: 'msg=' },
    });
    const filtered = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-log-filtered] [data-log-row]');
      if (el === null) throw new Error('no filtered row');
      return el;
    });
    expect(filtered.dataset['ord']).toBe('2');
    expect(
      within(filtered)
        .getAllByRole('treeitem')
        .map((e) => e.textContent),
    ).toEqual(['level: info', 'msg: a b', 'n: 3']);
    expect(filtered.style.height).toBe(`${String(ROW + NODE * 3 + 4)}px`);
    const b = filtered.querySelector<HTMLElement>('[data-log-disclosure]');
    fireEvent.click(b ?? document.body);
    expect(within(filtered).queryByRole('tree')).toBeNull();
  });
});

/** Fixture J row 0 printed (T26 §10). */
const J0_PRETTY =
  '{\n  "a": 1,\n  "b": {\n    "c": [\n      1,\n      2.50,\n      {}\n    ]\n  },\n' +
  '  "d": "x\\u00e9",\n  "e": 12345678901234567890\n}';
const lineText = (ord: number): string | null =>
  row(ord).querySelector('[data-log-line]')?.textContent ?? null;

describe('unit:log-stream-json prettify (#370)', () => {
  it('S9 Prettify JSON prints JSON rows only; the tree, the filter and the Inspector use the raw line', async () => {
    const onInspect = vi.fn();
    await mount({ prettify: true, onInspect });
    expect(lineText(0)).toBe(J0_PRETTY);
    expect(lineText(1)).toBe('[]');
    expect(lineText(2)).toBe('level=info msg="a b" n=3');
    expect(lineText(3)).toBe('plain line 3');
    // JSON candidates are measured rows (as wrapped rows); the others keep the fixed height.
    expect(row(0)).toHaveAttribute('data-pretty');
    expect(row(1)).toHaveAttribute('data-pretty');
    expect(row(2)).not.toHaveAttribute('data-pretty');
    // The tree reads the raw line.
    fireEvent.click(disclosure(0) ?? document.body);
    expect(nodes(0).map((e) => e.textContent)).toEqual([
      'a: 1',
      'b: {…} 1 key',
      'd: "xé"',
      'e: 12345678901234567890',
    ]);
    // An open prettified row is measured, not set.
    expect(row(0).style.height).toBe('');
    fireEvent.click(row(0));
    expect(onInspect).toHaveBeenCalledTimes(1);
    expect(onInspect.mock.calls[0]?.[0]).toMatchObject({ line: J0 });
    // Filter lines matches the raw text (`"a":1` is not in the printed text).
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter lines' }), {
      target: { value: '"a":1' },
    });
    const filtered = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-log-filtered] [data-log-row]');
      if (el === null) throw new Error('no filtered row');
      return el;
    });
    expect(filtered.dataset['ord']).toBe('0');
    expect(filtered.querySelector('[data-log-line]')?.textContent).toBe(J0_PRETTY);
  });

  it('S11 the Display menu toggles Minimap and Prettify JSON', async () => {
    const onMinimapChange = vi.fn();
    const onPrettifyChange = vi.fn();
    const r = await mount({ onMinimapChange, onPrettifyChange });
    expect(lineText(0)).toBe(J0);
    fireEvent.click(screen.getByRole('button', { name: 'Display' }));
    const pretty = await screen.findByRole('menuitemcheckbox', { name: 'Prettify JSON' });
    expect(pretty).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('menuitemcheckbox', { name: 'Minimap' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    fireEvent.click(pretty);
    expect(onPrettifyChange).toHaveBeenCalledWith(true);
    expect(onMinimapChange).not.toHaveBeenCalled();
    r.rerenderWith({ prettify: true });
    expect(lineText(0)).toBe(J0_PRETTY);
    r.rerenderWith({ prettify: false });
    expect(lineText(0)).toBe(J0);
    expect(row(0)).not.toHaveAttribute('data-pretty');
  });

  it('S12 only the items with a change handler are shown', async () => {
    await mount({ onPrettifyChange: vi.fn() });
    fireEvent.click(screen.getByRole('button', { name: 'Display' }));
    await screen.findByRole('menuitemcheckbox', { name: 'Prettify JSON' });
    expect(screen.queryByRole('menuitemcheckbox', { name: 'Minimap' })).toBeNull();
  });
});

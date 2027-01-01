/**
 * `unit:map-first` (SRF-087, T23-047): what the map shows before all its requests are counted: a first one of 100, said as such, which
 * the whole one replaces without moving what is read or pressed; and what it is told apart by before that is known for sure.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../test/editorDom';
import { StubApi } from '../../../api/StubApi';
import type {
  Calls,
  CallsRequest,
  Splits,
  SplitsRequest,
  TraceAttribute,
} from '../../../api/traces';
import { ApiError } from '../../../api/types';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { madeCalls } from '../../../test/madeCalls';
import { renderApp } from '../../../test/renderApp';

const page = (more = '') =>
  `/t/demo/query/traceql/map?from=2026-11-18T13:35:00.000Z&to=2026-11-18T14:35:00.000Z&refresh=off${more}`;
const SHOP: TraceAttribute = { scope: 'resource', key: 'shop' };
const HOUSE: TraceAttribute = { scope: 'resource', key: 'house' };

beforeEach(() => {
  installResizeObserver();
  localStorage.clear();
});

const map = () => screen.findByRole('group', { name: /^Map of calls/ });
const box = (name: RegExp) => screen.getByRole('button', { name });
/** The whole map is there, and waits. */
const there = () => screen.findByRole('button', { name: '1,000 are counted: show them' });
const sentence = () => within(screen.getByRole('main')).getByRole('heading', { level: 2 });
const place = (name: RegExp) =>
  ['x', 'y'].map((k) => box(name).style.getPropertyValue(`--${k}`)).join();
const splits = (...of: TraceAttribute[]): Splits => ({
  items: of.map((attribute) => ({ attribute, values: 4, coverage: 1, score: 1 })),
  traces: 50,
  completeness: { truncated: false, warnings: [], infos: [] },
});

/** Answers that come when they are let. */
class Held<R, T> {
  readonly asked: R[] = [];
  #ends: { readonly ok: (v: T) => void; readonly no: (e: Error) => void }[] = [];
  readonly ask = (r: R): Promise<T> => {
    this.asked.push(r);
    return new Promise((ok, no) => this.#ends.push({ ok, no }));
  };
  async answer(i: number, v: T | Error): Promise<void> {
    await waitFor(() => {
      expect(this.#ends.length).toBeGreaterThan(i);
    });
    await act(async () => {
      if (v instanceof Error) this.#ends[i]?.no(v);
      else this.#ends[i]?.ok(v);
      await new Promise((done) => setTimeout(done, 0));
    });
  }
}

async function opened(more = '&by=resource.shop') {
  const calls = new Held<CallsRequest, Calls>();
  const asked = new Held<SplitsRequest, Splits>();
  const api = new StubApi();
  const stub = await api.traces();
  vi.spyOn(api, 'traces').mockResolvedValue({
    ...stub,
    calls: (_t, r) => calls.ask(r),
    splits: (_t, r) => asked.ask(r),
  });
  const from = () => calls.asked.map((r) => r.traces);
  return { calls, splits: asked, from, ...renderApp(page(more), { api }) };
}

const FIRST = madeCalls({ a: {}, b: {}, c: {} }, { 'a>b': {}, 'a>c': {} }, { traces: 100 });
const SAME = madeCalls({ a: {}, b: {}, c: {} }, { 'a>b': {}, 'a>c': { failed: 0.5 } });
const MORE = madeCalls({ a: {}, b: {}, c: {}, bb: {} }, { 'a>b': {}, 'a>bb': {}, 'a>c': {} });

describe('unit:map-first', () => {
  it('shows the map of 100 requests as what it is, then that of all, with each box where it was', async () => {
    const { calls, from } = await opened();
    await waitFor(() => {
      expect(from()).toEqual([100]);
    });
    await calls.answer(0, FIRST);
    await map();
    expect(screen.getByText('counted from 100 requests so far')).toBeInTheDocument();
    expect(sentence()).toHaveTextContent(/^So far: Nothing stands out\.$/);
    expect(from()).toEqual([100, 1000]);
    const was = [/^a,/, /^b,/, /^c,/].map(place);
    await calls.answer(1, SAME);
    expect(await screen.findByText('counted from 1,000 requests')).toBeInTheDocument();
    expect(sentence()).toHaveTextContent('50 % of the calls from a to c fail, by what a records.');
    expect(sentence()).not.toHaveTextContent('So far');
    expect([/^a,/, /^b,/, /^c,/].map(place)).toEqual(was);
  });

  it('a refresh has a map to go on from, so it asks for the whole one alone', async () => {
    const { calls, from, user } = await opened();
    await calls.answer(0, FIRST);
    await calls.answer(1, SAME);
    await user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await waitFor(() => {
      expect(from()).toEqual([100, 1000, 1000]);
    });
  });

  it('what is pointed at doesn’t move away: a map with other places waits, and says that it is there', async () => {
    const { calls } = await opened();
    await calls.answer(0, FIRST);
    await map();
    const was = place(/^c,/);
    fireEvent.pointerOver(box(/^c,/));
    await calls.answer(1, MORE);
    await there();
    expect(place(/^c,/)).toBe(was);
    expect(screen.queryByRole('button', { name: /^bb,/ })).toBeNull();
    expect(screen.getByText('counted from 100 requests so far')).toBeInTheDocument();
    // The pointer goes on to nothing.
    fireEvent.pointerOver(await map());
    expect(await screen.findByRole('button', { name: /^bb,/ })).toBeInTheDocument();
    expect(await screen.findByText('counted from 1,000 requests')).toBeInTheDocument();
  });

  it('while it waits the sentence is that of the whole map, and a press shows it', async () => {
    const { calls } = await opened();
    await calls.answer(0, FIRST);
    await map();
    fireEvent.pointerOver(box(/^c,/));
    await calls.answer(
      1,
      madeCalls({ a: {}, b: { failed: 1 }, c: {}, bb: {} }, { 'a>b': {}, 'a>bb': {}, 'a>c': {} }),
    );
    const show = await there();
    expect(sentence()).toHaveTextContent(/b fails 100 % of its calls\./);
    expect(sentence()).not.toHaveTextContent('So far');
    fireEvent.click(show);
    expect(await screen.findByRole('button', { name: /^bb,/ })).toBeInTheDocument();
  });

  it('a chosen box is no reason to wait: it stays chosen', async () => {
    const { calls } = await opened('&by=resource.shop&focus="c"');
    await calls.answer(0, FIRST);
    await map();
    await calls.answer(1, MORE);
    expect(await screen.findByRole('button', { name: /^bb,/ })).toBeInTheDocument();
    expect(box(/^c,/)).toHaveAttribute('aria-pressed', 'true');
  });

  it('it waits until the next refresh at the latest; one that fails is no failure of the whole map', async () => {
    const { calls, from, user } = await opened();
    await calls.answer(0, FIRST);
    await map();
    fireEvent.pointerOver(box(/^c,/));
    await calls.answer(1, MORE);
    await there();
    act(() => {
      screen.getByRole('button', { name: 'Refresh now' }).focus();
    });
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('button', { name: /^bb,/ })).toBeInTheDocument();
    await waitFor(() => {
      expect(from()).toEqual([100, 1000, 1000]);
    });
    await calls.answer(2, new ApiError('timeout', 'too slow'));
    expect(
      await screen.findByText('The map could not be read anew, so it is an older one.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/^Only these/)).toBeNull();
  });

  it('what was only true of 100 requests goes: no column of theirs, and no box as not seen now', async () => {
    const { calls } = await opened();
    await calls.answer(
      0,
      madeCalls(
        { a: {}, b: {}, c: {}, lost: { value: null, recorded: false } },
        { 'b>c': {}, 'c>lost': {} },
        { traces: 100 },
      ),
    );
    const heads = async () =>
      within(await map())
        .getAllByText(/^(Entry|\d calls? in)$/)
        .map((e) => e.textContent);
    expect(await heads()).toEqual(['Entry', '1 call in', '2 calls in']);
    await calls.answer(
      1,
      madeCalls(
        { a: {}, b: {}, c: {}, db: { recorded: false, attribute: HOUSE } },
        { 'a>b': {}, 'b>c': {}, 'c>db': {} },
      ),
    );
    expect(await screen.findByText('counted from 1,000 requests')).toBeInTheDocument();
    expect(await heads()).toEqual(['Entry', '1 call in', '2 calls in', '3 calls in']);
    expect(screen.queryByRole('button', { name: /not seen now/ })).toBeNull();
  });

  it('the table of a part says so, also in the name of its file', async () => {
    const { calls, user } = await opened();
    await calls.answer(0, FIRST);
    await map();
    await user.keyboard('{Shift>}T{/Shift}');
    expect(await screen.findByRole('grid', { name: 'Boxes so far' })).toBeInTheDocument();
    expect(screen.getByText('3 rows, counted from 100 requests so far')).toBeInTheDocument();
    await calls.answer(1, SAME);
    expect(await screen.findByRole('grid', { name: 'Boxes' })).toBeInTheDocument();
    expect(screen.getByText('3 rows')).toBeInTheDocument();
  });

  it('with the same places it takes the numbers at once, whatever is pointed at on the map', async () => {
    const { calls } = await opened();
    await calls.answer(0, FIRST);
    await map();
    fireEvent.pointerOver(box(/^c,/));
    await calls.answer(1, SAME);
    expect(await screen.findByText('counted from 1,000 requests')).toBeInTheDocument();
  });

  it('nor a row beside the map that is pointed at, whose order follows the numbers', async () => {
    const { calls } = await opened();
    await calls.answer(0, FIRST);
    await map();
    const side = within(screen.getByRole('complementary', { name: 'On the map' }));
    fireEvent.pointerOver(side.getByRole('button', { name: /^c/ }));
    await calls.answer(1, SAME);
    await there();
    expect(screen.getByText('counted from 100 requests so far')).toBeInTheDocument();
    fireEvent.pointerLeave(screen.getByRole('main'));
    fireEvent.pointerOver(await map());
    expect(await screen.findByText('counted from 1,000 requests')).toBeInTheDocument();
  });

  it('from a part it never says that something isn’t there', async () => {
    const { calls } = await opened('&by=resource.shop&focus="bb"');
    await calls.answer(0, madeCalls({}, {}, { traces: 0 }));
    expect(screen.queryByText('No requests in this time')).toBeNull();
    await calls.answer(1, SAME);
    expect(await screen.findByText('bb isn’t in the requests of this time')).toBeInTheDocument();
  });

  it('nor on a first map: not of what the address names, and not that requests begin somewhere', async () => {
    const { calls, view } = await opened('&by=resource.shop&focus="bb"');
    await calls.answer(0, FIRST);
    await map();
    expect(screen.queryByText(/isn’t in the requests of this time/)).toBeNull();
    view.unmount();
    const other = await opened('&by=resource.shop&focus="a"');
    await other.calls.answer(0, FIRST);
    await map();
    expect(screen.queryByText('Requests begin here')).toBeNull();
  });

  it('a first one that fails is no failure; when the whole one does, that is said, and only it is tried again', async () => {
    const { calls, view } = await opened();
    await calls.answer(0, new ApiError('timeout', 'too slow'));
    expect(screen.queryByText('The calls could not be counted')).toBeNull();
    await calls.answer(1, SAME);
    expect(await screen.findByText('counted from 1,000 requests')).toBeInTheDocument();
    view.unmount();
    const other = await opened();
    await other.calls.answer(0, FIRST);
    await other.calls.answer(1, new ApiError('timeout', 'too slow'));
    expect(
      await screen.findByText('Only these 100 requests could be counted.'),
    ).toBeInTheDocument();
    await other.user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(other.from()).toEqual([100, 1000, 1000]);
    });
  });

  it('a first one that takes long doesn’t hold up the whole one', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { calls, from } = await opened();
      await waitFor(() => {
        expect(from()).toEqual([100]);
      });
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(from()).toEqual([100, 1000]);
      await calls.answer(1, SAME);
      await calls.answer(0, FIRST);
      expect(await screen.findByText('counted from 1,000 requests')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('unit:map-first, a source that fails for a moment', () => {
  const DOWN = new ApiError('unavailable', 'bad gateway');
  const second = () => act(() => vi.advanceTimersByTimeAsync(1_500));
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('the first reads are tried once more by themselves, while it goes on counting', async () => {
    const { calls, splits: s, from } = await opened('');
    await s.answer(0, DOWN);
    expect(s.asked).toHaveLength(1);
    expect(screen.queryByText('What tells these steps apart could not be read')).toBeNull();
    await second();
    await s.answer(1, splits(SHOP));
    await calls.answer(0, DOWN);
    expect(from()).toEqual([100]);
    await second();
    expect(from()).toEqual([100, 100]);
    await calls.answer(1, FIRST);
    expect(await screen.findByText('counted from 100 requests so far')).toBeInTheDocument();
  });

  it('never more than once, and not when it was too slow or refused', async () => {
    const twice = await opened('');
    await twice.splits.answer(0, DOWN);
    await second();
    await twice.splits.answer(1, DOWN);
    await second();
    expect(twice.splits.asked).toHaveLength(2);
    expect(screen.getByText('What tells these steps apart could not be read')).toBeInTheDocument();
    twice.view.unmount();
    for (const kind of ['timeout', 'queryInvalid'] as const) {
      const { splits: s, view } = await opened('');
      await s.answer(0, new ApiError(kind, 'no'));
      await second();
      expect(s.asked).toHaveLength(1);
      view.unmount();
    }
  });
});

describe('unit:map-first, what it is told apart by', () => {
  const by = (calls: Held<CallsRequest, Calls>) =>
    calls.asked.map((r) => ('key' in r.split ? r.split.key : ''));

  it('the first time by a choice from 50 requests, which all of them confirm once the map is there', async () => {
    const { calls, splits: s } = await opened('');
    await s.answer(0, splits(SHOP, HOUSE));
    expect(s.asked.map((r) => r.traces)).toEqual([50]);
    await calls.answer(0, FIRST);
    expect(s.asked).toHaveLength(1);
    await calls.answer(1, SAME);
    await waitFor(() => {
      expect(s.asked.map((r) => r.traces)).toEqual([50, undefined]);
    });
    // Another one is better, but this one still tells them apart: it stays, and the next visit begins with the better one.
    await s.answer(1, splits(HOUSE, SHOP));
    expect(by(calls)).toEqual(['shop', 'shop']);
  });

  it('the next time at once by what it was then; by another only if that tells nothing apart any more', async () => {
    const before = await opened('');
    await before.splits.answer(0, splits(HOUSE, SHOP));
    await before.calls.answer(0, FIRST);
    await before.calls.answer(1, SAME);
    await before.splits.answer(1, splits(HOUSE, SHOP));
    before.view.unmount();
    const { calls, splits: s } = await opened('');
    await calls.answer(0, FIRST);
    await map();
    expect(s.asked).toHaveLength(0);
    await calls.answer(1, SAME);
    await s.answer(0, splits(SHOP));
    await waitFor(() => {
      expect(by(calls)).toEqual(['house', 'house', 'shop']);
    });
  });
  it('after that by what was found in this visit, also when the time is another', async () => {
    localStorage.setItem('pulsus-dash.mapSplits', '[["demo","resource.shop"]]');
    const { calls, splits: s, router } = await opened('');
    await calls.answer(0, FIRST);
    await calls.answer(1, SAME);
    await s.answer(0, splits(HOUSE));
    await calls.answer(2, FIRST);
    await calls.answer(3, SAME);
    expect(by(calls)).toEqual(['shop', 'shop', 'house', 'house']);
    await act(() => router.navigate(page().replace('T13:35', 'T13:05')));
    await waitFor(() => {
      expect(by(calls)).toEqual(['shop', 'shop', 'house', 'house', 'house']);
    });
  });
});

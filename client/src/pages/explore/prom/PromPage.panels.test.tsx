// unit:add-to-board, over many combinations (SRF-082, T09 §4.9): what a board draws of the panel is what the page draws, series
// by series, in the same unit and on the same axis; or adding waits, or is refused, with a reason.
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor as waitLong,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NewPanel } from '../../../boards/addPanel';
import { resetQueryLanguages } from '../../../boards/useQueryLanguage';
import { ApiError, type RangeRequest } from '../../../api/types';
import type { RangeResult } from '../../../data/decode';
import type { FrameData } from '../../../data/frames';
import type { VisSpec } from '../../../engine/api';
import {
  frameOf,
  openBoard,
  ready,
  settled as drawnOnBoard,
  show,
} from '../../../test/boardPanelKit';
import { lastData, lastSpec, plannedAs, range, ser } from '../../../test/exploreTestKit';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../../test/fakeIntersectionObserver';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { boardButton, hintOf, later, steps } from '../../../test/promPageKit';
import { page } from '../../../test/promSeveralKit';
import { unitDimension } from '../../../vis/units';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));
const given: { panel: NewPanel | null } = { panel: null };
vi.mock('../../boards/AddToBoardDialog', () => ({
  AddToBoardDialog: ({ panel }: { panel: NewPanel }) => {
    given.panel = panel;
    return null;
  },
}));

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  given.panel = null;
});
afterEach(() => {
  cleanup();
  uninstallIntersectionObserver();
});

/** Many cases, each quick: one that goes wrong says so soon. */
const waitFor = <T,>(f: () => T) => waitLong(f, { timeout: 2500 });

const STATES = ['answered', 'loading', 'failed', 'hidden'] as const;
const KINDS = ['line', 'bars', 'stat'] as const;
interface Query {
  readonly state: (typeof STATES)[number];
  readonly rate: boolean;
  readonly unit: 'bytes' | 'seconds';
}
interface Case {
  readonly kind: (typeof KINDS)[number];
  readonly queries: readonly Query[];
}
/** Counters, so that their rate can be on or off. */
const textOf = (q: Query, i: number) => `m${String(i)}_${q.unit}_total`;
const nameOf = ({ kind, queries }: Case) =>
  `${kind}: ${queries.map((q) => `${q.state} ${q.unit}${q.rate ? '' : ' as it is'}`).join(', ')}`;

/** As the server: only a bare counter gets its rate, whose numbers are others. */
type Asked = Pick<RangeRequest, 'query' | 'rate'>;
function answer({ query, rate }: Asked): RangeResult {
  const bare = /^m(\d)_\w+_total$/.exec(query);
  const nth = Number(/m(\d)/.exec(query)?.[1] ?? 0) + 1;
  const isRated = bare !== null && rate !== false;
  const v = nth * (isRated ? 10 : 1000);
  return {
    ...range([ser(1, { job: 'x' }, [v, v + 1]), ser(2, { job: 'y' }, [v + 2, v + 3])]),
    planned: plannedAs(query, { rateCandidate: bare !== null, rateApplied: isRated }),
  };
}

/** Each line by its numbers: what they are, and where they stand. */
function linesOf(spec: VisSpec | undefined, data: FrameData | undefined) {
  if (spec === undefined || data === undefined) return null;
  const formats = 'fieldFormat' in spec ? (spec.fieldFormat ?? {}) : {};
  const all: [string, Float64Array | number[]][] =
    data.kind === 'series'
      ? // Of lines, a stat draws the first alone.
        (spec.kind === 'stat' ? data.series.slice(0, 1) : data.series).map((s) => [s.key, s.values])
      : 'tiles' in data
        ? data.tiles.map((x) => [x.key, [x.value]])
        : [];
  const lines = all.map(([key, every]) => {
    // A tile has the last one.
    const values = spec.kind === 'stat' ? every.slice(-1) : every;
    const isRight = spec.kind === 'line' && spec.seriesStyle?.[key]?.axis === 'right';
    const unit = formats[key]?.unit ?? ('unit' in spec ? spec.unit : { kind: 'none' as const });
    return [
      Array.from(values).join(' '),
      { unit: unitDimension(unit), axis: isRight ? 'right' : 'left' },
    ] as const;
  });
  const limits = 'thresholds' in spec ? (spec.thresholds ?? []) : [];
  return { kind: spec.kind, lines: new Map(lines), limits: limits.map((x) => x.value) };
}

/** What the page's stub answers. */
let answers: (req: Asked) => Promise<RangeResult> = () => Promise.reject(new Error('none'));

async function openPage({ kind, queries }: Case) {
  const texts = queries.map(textOf);
  const letters = (of: (q: Query, i: number) => boolean) =>
    queries.map((q, i) => (of(q, i) ? 'ABC'.charAt(i) : '')).join('');
  const [first, ...rest] = texts;
  const rateOff = letters((q, i) => i > 0 && !q.rate);
  const hide = letters((q) => q.state === 'hidden');
  const p = await page(
    first,
    rest.map((q) => `&q=${q}`).join('') +
      `&vis=${kind}&line=7` +
      (queries[0]?.rate === false ? '&rate=off' : '') +
      (rateOff === '' ? '' : `&rateOff=${rateOff}`) +
      (hide === '' ? '' : `&hide=${hide}`),
    (query, _from, rate) => answers({ query, rate }),
  );
  return p;
}

const of = <T,>(all: readonly T[], i: number): T => all[i % all.length] as T;
const query = (state: Query['state'], n: number): Query => ({
  state,
  rate: n % 2 === 0,
  unit: (n >> 1) % 2 === 0 ? 'bytes' : 'seconds',
});
/** One query in every way; two in every pair of states; three in a spread of them. */
const CASES: readonly Case[] = [
  ...KINDS.flatMap((kind) =>
    STATES.flatMap((state, s) =>
      [0, 1].map((n) => ({ kind, queries: [query(state, n + 2 * (s % 2))] })),
    ),
  ),
  ...KINDS.flatMap((kind, k) =>
    STATES.flatMap((a, i) =>
      STATES.map((b, j) => {
        const n = 7 * i + 5 * j + 3 * k;
        return { kind, queries: [query(a, n), query(b, (n >> 2) + j)] };
      }),
    ),
  ),
  // Both answered is what matters most: every rate and unit.
  ...KINDS.flatMap((kind) =>
    Array.from({ length: 16 }, (_, n) => ({
      kind,
      queries: [query('answered', n & 3), query('answered', n >> 2)],
    })),
  ),
  ...Array.from({ length: 27 }, (_, n) => ({
    kind: of(KINDS, n),
    queries: [0, 1, 2].map((i) =>
      query(of(['answered', 'answered', 'failed', 'hidden'], (n >> i) + i * n), 5 * n + 3 * i),
    ),
  })),
];

describe('unit:add-to-board draws what the page draws', () => {
  it.each(CASES.map((c) => [nameOf(c), c] as const))('%s', async (_, c) => {
    const { queries } = c;
    const stateOf = (text: string) => queries.find((q, i) => textOf(q, i) === text)?.state;
    answers = (req) => {
      const state = stateOf(req.query);
      if (state === 'loading') return new Promise(() => undefined);
      if (state === 'failed') return Promise.reject(new ApiError('unavailable', 'down'));
      return Promise.resolve(answer(req));
    };
    const p = await openPage(c);
    const has = (state: Query['state']) => queries.some((q) => q.state === state);
    const drawn = queries.filter((q) => q.state === 'answered').length;
    await waitFor(() => {
      const now = linesOf(lastSpec(p.engine), lastData(p.engine));
      expect(now?.lines.size ?? 0).toBe(drawn * 2);
    });
    await later(5);
    const seen = drawn === 0 ? null : linesOf(lastSpec(p.engine), lastData(p.engine));

    // Without anything to draw there is no chart, nor what can be done with it.
    if (queries.every((q) => q.state === 'hidden')) {
      expect(screen.queryByRole('button', { name: 'Add to a board' })).toBeNull();
      return;
    }
    const item = await screen.findByRole('button', { name: 'Add to a board' });
    const isRefused = has('loading') || has('failed') || drawn === 0;
    if (isRefused) {
      expect(item).toHaveAttribute('aria-disabled', 'true');
      expect(hintOf(item)).not.toBe('');
      return;
    }
    fireEvent.click(item);
    await waitFor(() => {
      expect(given.panel).not.toBeNull();
    });
    const { panel } = given;
    if (panel === null || seen === null) throw new Error('nothing to compare');
    expect(panel.vis.kind).toBe(seen.kind);
    cleanup();

    // There all of them answer.
    const t = openBoard([{ ...panel, id: 'p-1', title: 'P', grid: { x: 0, y: 0, w: 6, h: 8 } }]);
    t.range.mockImplementation((_t, req) => Promise.resolve(answer(req)));
    await ready('P');
    show('P');
    await drawnOnBoard(t, 'P');
    const shown = queries.filter((q) => q.state !== 'hidden').length;
    const board = () => {
      const f = frameOf(t, 'P');
      return linesOf(
        f?.last('setSpec')?.[0] as VisSpec | undefined,
        f?.last('setData')?.[0] as FrameData | undefined,
      );
    };
    await waitFor(() => {
      expect(board()?.lines.size).toBe(shown * 2);
    });
    const there = board();
    expect(there?.kind).toBe(seen.kind);
    expect(there?.limits).toEqual(seen.limits);
    for (const [values, line] of seen.lines) {
      const same = there?.lines.get(values);
      expect(same?.unit, values).toBe(line.unit);
      expect(same?.axis, values).toBe(line.axis);
    }
  });
});

describe('unit:add-to-board while the rate is switched', () => {
  it('waits for the answer without the rate, and has the counter as it is', async () => {
    let release: () => void = () => undefined;
    answers = (req) =>
      req.rate
        ? Promise.resolve(answer(req))
        : new Promise((r) => {
            release = () => {
              r(answer(req));
            };
          });
    const p = await openPage({
      kind: 'line',
      queries: [{ state: 'answered', rate: true, unit: 'bytes' }],
    });
    await waitFor(() => {
      expect(linesOf(lastSpec(p.engine), lastData(p.engine))?.lines.size).toBe(2);
    });
    fireEvent.click(await within(steps()).findByRole('button', { name: 'Take rate out' }));
    await waitFor(() => {
      expect(p.params().get('rate')).toBe('off');
    });
    await waitFor(() => {
      expect(boardButton()).toHaveAttribute('aria-disabled', 'true');
    });
    expect(hintOf(boardButton())).toContain('still being read');
    act(() => {
      release();
    });
    await waitFor(() => {
      expect(boardButton()).not.toHaveAttribute('aria-disabled');
    });
    fireEvent.click(boardButton());
    await waitFor(() => {
      expect(given.panel?.query?.text).toBe('(m0_bytes_total)');
    });
    expect(given.panel?.vis).toMatchObject({ kind: 'line', unit: { id: 'bytes' } });
    expect(given.panel?.vis.thresholds?.steps).toHaveLength(1);
  });
});

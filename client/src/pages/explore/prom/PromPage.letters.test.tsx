// unit:prom-several, what belongs to a letter (SRF-030, T09 §4.9): no line, number or text is ever shown or written under
// the letter of another query, however slow or broken an answer is.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../../api/types';
import type { RangeResult } from '../../../data/decode';
import {
  bodyRows,
  HOUR,
  lastData,
  lastSpec,
  plannedAs,
  range,
  ser,
  setDraft,
  textbox,
  W0,
} from '../../../test/exploreTestKit';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { card, later, press, said, search } from '../../../test/promPageKit';
import {
  A,
  B,
  button,
  inHand,
  more,
  names,
  other,
  page,
  settled,
  tick,
  undo,
} from '../../../test/promSeveralKit';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  cleanup();
});

type Page = Awaited<ReturnType<typeof page>>;
const FAILS = new ApiError('unavailable', 'down');
const never = () => new Promise<RangeResult>(() => undefined);
const one = (q: string, job: string, v: number): RangeResult => ({
  ...range([ser(1, { job }, [v, v])]),
  planned: plannedAs(q),
});
const drawnNames = (p: Page) => {
  const d = lastData(p.engine);
  return d?.kind === 'series'
    ? d.series.map((s) => s.name ?? `{job="${s.labels['job'] ?? ''}"}`)
    : [];
};
const alt = (code: string, o: Partial<KeyboardEventInit> = {}, at: Element = document.body) =>
  fireEvent.keyDown(at, { code, key: code, altKey: true, shiftKey: true, ...o });
const openSave = () => {
  fireEvent.click(button('Save'));
  return screen.findByRole('menu', { name: 'Save' });
};
const notes = () => document.querySelector('[data-save-notes]')?.textContent ?? '';

describe('unit:prom-several an answer is of its letter', () => {
  const removal = (b: () => RangeResult | Error | Promise<RangeResult>) =>
    page('aa', more('bbbb', 'cc'), (q) =>
      q === 'bbbb' ? b() : one(q, q === 'aa' ? 'ofA' : 'ofC', 1),
    );

  it.each([
    ['slow', never],
    ['failed', () => FAILS],
  ])('A goes while B is %s: nothing of A stands under B', async (_, b) => {
    const p = await removal(b);
    await settled(2);
    fireEvent.click(button('Take query A out'));
    await waitFor(() => {
      expect(p.all()).toEqual(['bbbb', 'cc']);
    });
    await later(30);
    expect(names()).toEqual(['C · cc']);
    expect(drawnNames(p)).toEqual(['C · {job="ofC"}']);
    // B alone.
    fireEvent.click(button('Take query C out'));
    await waitFor(() => {
      expect(p.all()).toEqual(['bbbb']);
    });
    await later(30);
    expect(bodyRows()).toHaveLength(0);
    expect(document.body.textContent).not.toMatch(/of[AC]\b/);
  });

  it('Undo brings A back: nothing of B stands under it before its own answer', async () => {
    let release: (r: RangeResult) => void = () => undefined;
    let isSlow = false;
    const p = await page('aa', more('bbbb'), (q) => {
      if (q === 'bbbb') return one(q, 'ofB', 1);
      if (!isSlow) return one(q, 'ofA', 1);
      return new Promise((r) => {
        release = r;
      });
    });
    await settled(2);
    fireEvent.click(button('Take query A out'));
    await settled(1);
    isSlow = true;
    // As one that has expired.
    p.queryClient.removeQueries({ predicate: (x) => x.queryKey.includes('aa') });
    undo();
    await waitFor(() => {
      expect(p.all()).toEqual(['aa', 'bbbb']);
    });
    await later(30);
    expect(drawnNames(p)).toEqual(['B · {job="ofB"}']);
    act(() => {
      release(one('aa', 'ofA', 2));
    });
    await settled(2);
    expect(drawnNames(p)).toEqual(['A · {job="ofA"}', 'B · {job="ofB"}']);
  });

  it('a letter that comes back for another query begins with nothing', async () => {
    const p = await page('aa', more('b', 'c', 'd', 'e', 'f'), (q) =>
      q === 'zz' ? never() : one(q, `of-${q}`, 1),
    );
    await settled(6);
    fireEvent.click(button('Take query A out'));
    await settled(5);
    fireEvent.click(button('Add query'));
    await waitFor(() => {
      expect(inHand()).toBe('A');
    });
    setDraft('zz');
    fireEvent.click(await other('B'));
    await waitFor(() => {
      expect(p.all()[0]).toBe('zz');
    });
    await later(30);
    expect(names().filter((n) => n?.startsWith('A'))).toEqual([]);
    expect(bodyRows()).toHaveLength(5);
  });

  it('a new text of the same query keeps its last lines until the next come', async () => {
    const p = await page('aa', more('bbbb'), (q) => (q === 'aa + 1' ? never() : null));
    await settled(4);
    setDraft('aa + 1');
    fireEvent.click(await other('B'));
    await waitFor(() => {
      expect(p.all()).toEqual(['aa + 1', 'bbbb']);
    });
    await later(30);
    expect(bodyRows()).toHaveLength(4);
  });

  it('a line shown alone doesn’t choose one of another query', async () => {
    const p = await page('aa', more('bbbb'));
    await settled(4);
    const row = bodyRows().find((r) => r.textContent.includes('A · x'));
    fireEvent.click(within(row as HTMLElement).getByRole('button', { name: /^A · .*x/ }));
    await waitFor(() => {
      expect(document.querySelector('[data-row-button][aria-pressed="true"]')).not.toBeNull();
    });
    fireEvent.click(button('Take query A out'));
    await settled(2);
    expect(p.all()).toEqual(['bbbb']);
    for (const r of bodyRows())
      expect(r.querySelector('[data-row-button]')).toHaveAttribute('aria-pressed', 'false');
  });
});

describe('unit:prom-several numbers in two units', () => {
  const SECONDS = 'pay_latency_seconds';
  const BYTES = 'node_memory_bytes';
  const two = (first: string, second: string, extra = '') =>
    page(first, more(second) + extra, (q) => ({
      ...range([
        ser(1, { job: 'x' }, q === SECONDS ? [0.5, 0.25] : [2e9, 1.3e9]),
        ser(2, { job: 'y' }, q === SECONDS ? [0.1, 0.12] : [1e9, 1e9]),
      ]),
      planned: plannedAs(q),
    }));

  it('a limit begins at the highest line of the axis on the left, whatever the table is sorted by', async () => {
    const p = await two(SECONDS, BYTES);
    await settled(4);
    fireEvent.click(screen.getByRole('button', { name: /^Now/ }));
    search('function', 'limit');
    await press('function', /^limit, /);
    await waitFor(() => {
      expect(p.params().get('line')).toBe('0.25');
    });
  });

  it.each([
    [SECONDS, BYTES, '0.25'],
    [BYTES, SECONDS, '1300000000'],
  ])('> begins at the highest of the query in hand: %s', async (first, second, want) => {
    const p = await two(first, second);
    await settled(4);
    search('function', '>');
    await press('function', /^>, only above/);
    await waitFor(() => {
      expect(p.all()[0]).toBe(`${first} > ${want}`);
    });
  });

  const alertOf = async (p: Page) => {
    const menu = await openSave();
    const said = notes();
    const states: unknown[] = [];
    p.router.subscribe((x) => void states.push(x.location.state));
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Alert me' }));
    await waitFor(() => {
      expect(p.router.state.location.pathname).toContain('/alerts/rules/new');
    });
    const state = states.find((x) => typeof x === 'object' && x !== null && 'prefill' in x);
    return { said, prefill: (state as { prefill: Record<string, unknown> }).prefill };
  };

  it('an alert on a query of the other axis has no limit, and Save says so', async () => {
    const p = await two(BYTES, SECONDS, '&line=1300000000');
    await settled(4);
    fireEvent.click(await other('B'));
    const { said, prefill } = await alertOf(p);
    expect(prefill).toMatchObject({ query: SECONDS });
    expect(prefill).not.toHaveProperty('threshold');
    expect(said).toContain('The limit isn’t taken along');
  });

  it('one of the axis on the left has it, and nothing is said of that', async () => {
    const p = await two(BYTES, SECONDS, '&line=1300000000');
    await settled(4);
    const { said, prefill } = await alertOf(p);
    expect(prefill).toMatchObject({ query: BYTES, threshold: 1.3e9 });
    expect(said).not.toContain('The limit');
  });

  it('nor has one while the unit of the axis isn’t known', async () => {
    const p = await page(BYTES, `${more(SECONDS)}&line=1300000000`, (q) =>
      q === BYTES ? never() : null,
    );
    await settled(2);
    fireEvent.click(await other('B'));
    expect((await alertOf(p)).prefill).not.toHaveProperty('threshold');
  });

  it.each([
    ['the one that failed', 'A', undefined],
    ['the one that is drawn', 'B', 1.3e9],
  ])('the first query failed: %s', async (_, letter, threshold) => {
    const p = await page(SECONDS, `${more(BYTES)}&line=1300000000`, (q) =>
      q === SECONDS ? FAILS : null,
    );
    await settled(2);
    if (letter === 'B') fireEvent.click(await other('B'));
    const { said, prefill } = await alertOf(p);
    expect(prefill['threshold']).toBe(threshold);
    expect(said.includes('The limit isn’t taken along')).toBe(threshold === undefined);
  });

  it('bars have one axis: a limit begins at the highest of all, and any query may take it', async () => {
    const p = await two(SECONDS, BYTES, '&vis=bars');
    await settled(4);
    search('function', 'limit');
    await press('function', /^limit, /);
    await waitFor(() => {
      expect(p.params().get('line')).toBe('1300000000');
    });
    fireEvent.click(await other('B'));
    const { said, prefill } = await alertOf(p);
    expect(prefill['threshold']).toBe(1.3e9);
    expect(said).not.toContain('The limit');
  });

  it('waits with a panel until each query has answered, and one that failed has to go', async () => {
    let release: (e: Error) => void = () => undefined;
    await page(BYTES, more(SECONDS), (q) =>
      q === BYTES ? null : new Promise((_, no) => (release = no)),
    );
    await settled(2);
    const item = async () =>
      within(await openSave()).getByRole('menuitem', { name: /^Add to a board/ });
    expect(await item()).toHaveAttribute('aria-disabled', 'true');
    expect(notes()).toContain('Query B is still being read.');
    act(() => {
      release(FAILS);
    });
    await waitFor(() => {
      expect(notes()).toContain('Query B has no answer');
    });
    fireEvent.keyDown(screen.getByRole('menu', { name: 'Save' }), { key: 'Escape' });
    fireEvent.click(button('Hide query B'));
    await screen.findByRole('button', { name: 'Show query B' });
    expect(await item()).not.toHaveAttribute('aria-disabled');
  });
});

describe('unit:compare-run what stays', () => {
  const DAY = 24 * HOUR;
  const dashed = (p: Page) => {
    const s = lastSpec(p.engine);
    const d = lastData(p.engine);
    if (d?.kind !== 'series' || s?.kind !== 'line') return [];
    return d.series.filter((x) => s.seriesStyle?.[x.key]?.own?.dash != null).map((x) => x.name);
  };

  it('the dashed lines stay at a refresh until the next ones are there', async () => {
    let holds = false;
    const held: ((r: RangeResult) => void)[] = [];
    const p = await page(A, '&cmp=1d', (_q, from) =>
      from === W0 - DAY && holds ? new Promise((r) => held.push(r)) : null,
    );
    await waitFor(() => {
      expect(dashed(p)).toHaveLength(2);
    });
    holds = true;
    const n = p.engine.frames.at(-1)?.calls.length ?? 0;
    fireEvent.click(button('Refresh now'));
    await waitFor(() => {
      expect(held).toHaveLength(1);
    });
    await later(30);
    expect(dashed(p)).toHaveLength(2);
    // Nor were they gone for a moment.
    const drawn = (p.engine.frames.at(-1)?.calls ?? []).slice(n).flatMap((c) => {
      const d = c.method === 'setData' ? (c.args[0] as ReturnType<typeof lastData>) : undefined;
      return d?.kind === 'series' ? [d.series.length] : [];
    });
    expect(drawn.every((x) => x === 4)).toBe(true);
    // Those of another time go at once.
    fireEvent.click(await screen.findByRole('button', { name: 'How much earlier' }));
    fireEvent.click(await screen.findByRole('option', { name: '7d' }));
    await waitFor(() => {
      expect(dashed(p)).toContain('{job="x"} · 7d earlier');
    });
    expect(dashed(p)).toHaveLength(2);
  });

  it('a query that is hidden has none, and isn’t counted as gone', async () => {
    const p = await page(A, `${more(B)}&cmp=1d`);
    await waitFor(() => {
      expect(dashed(p)).toHaveLength(4);
    });
    fireEvent.click(button('Hide query A'));
    await waitFor(() => {
      expect(dashed(p)).toHaveLength(2);
    });
    await later(30);
    expect(document.querySelector('[data-earlier-note]')).toBeNull();
  });

  it('nothing is said of a query whose earlier time nobody asked for', async () => {
    let fails = false;
    const p = await page('aa', more('bbbb'), (q) => (fails && q === 'bbbb' ? FAILS : null));
    await settled(4);
    fails = true;
    fireEvent.click(button('Refresh now'));
    await later(100);
    // Its last lines stay.
    await settled(4);
    search('function', 'yesterday');
    await press('function', /^earlier, /);
    await waitFor(() => {
      expect(dashed(p)).toHaveLength(2);
    });
    await later(30);
    expect(document.querySelector('[data-earlier-note]')).toBeNull();
  });

  it('one query that fails leaves what is said of the others', async () => {
    await page('aa', `${more('bbbb')}&cmp=1d`, (q, from) => {
      if (q === 'bbbb') return FAILS;
      return from === W0 ? null : { ...range([]), planned: plannedAs(q) };
    });
    await settled(2);
    await waitFor(() => {
      expect(document.querySelector('[data-earlier-note]')).toHaveTextContent(
        'There is no data of 1d earlier.',
      );
    });
  });
});

describe('unit:prom-several typed text and keys', () => {
  it('what was typed is a step of its own before the press', async () => {
    const p = await page('aa');
    await settled(2);
    setDraft('aa + 12345');
    fireEvent.click(button('Add query'));
    await waitFor(() => {
      expect(p.all()).toEqual(['aa + 12345', '']);
    });
    undo();
    await waitFor(() => {
      expect(p.all()).toEqual(['aa + 12345']);
    });
    expect(textbox()).toHaveValue('aa + 12345');
    undo();
    await waitFor(() => {
      expect(p.all()).toEqual(['aa']);
    });
  });

  it('and before a press on a list', async () => {
    const p = await page(A);
    await settled(2);
    setDraft(`${A} + 1`);
    await press('function', /^max, highest/);
    await waitFor(() => {
      expect(p.all()).toEqual([`max(${A} + 1)`]);
    });
    undo();
    await waitFor(() => {
      expect(p.all()).toEqual([`${A} + 1`]);
    });
    expect(textbox()).toHaveValue(`${A} + 1`);
    undo();
    await waitFor(() => {
      expect(p.all()).toEqual([A]);
    });
  });

  it('a key that is held does it once, and writes nothing', async () => {
    const p = await page(A);
    await settled(2);
    alt('KeyD');
    for (let i = 0; i < 6; i++) expect(alt('KeyD', { repeat: true })).toBe(false);
    await waitFor(() => {
      expect(p.all()).toEqual([A, A]);
    });
    await later(30);
    expect(p.all()).toHaveLength(2);
  });

  it('in a text field a key that writes a sign of its own is left alone', async () => {
    const p = await page(A);
    await settled(2);
    const field = card('metric').querySelector('[data-tray-search]') as Element;
    for (const [code, key] of [
      ['KeyN', 'Ń'],
      ['KeyN', '˜'],
      ['KeyN', 'Dead'],
      ['KeyD', 'Î'],
    ] as const) {
      expect(alt(code, { key }, field)).toBe(true);
      expect(alt(code, { key }, textbox())).toBe(true);
    }
    await later(30);
    expect(p.all()).toEqual([A]);
    // Elsewhere nothing is written, whatever the layout.
    alt('KeyN', { key: 'Ń' });
    await waitFor(() => {
      expect(p.all()).toEqual([A, '']);
    });
  });

  it('where the key writes nothing of its own it works in a text field too', async () => {
    const p = await page(A);
    await settled(2);
    alt('KeyD', { key: 'D' }, textbox());
    await waitFor(() => {
      expect(p.all()).toEqual([A, A]);
    });
  });

  it('Add query is there in words with one query too', async () => {
    await page(A);
    await settled(2);
    expect(button('Add query')).toHaveTextContent('Add query');
  });
});

describe('unit:prom-several ticks that wait', () => {
  it('the seventh is refused, and what is pressed next goes to the sixth', async () => {
    const p = await page('a1', more('a2', 'a3', 'a4', 'max(a5)'));
    await settled(10);
    fireEvent.click(await other('E'));
    const [x, y] = [await tick(A), await tick(B)];
    fireEvent.click(x);
    fireEvent.click(y);
    await waitFor(() => {
      expect(p.all()).toHaveLength(6);
    });
    await later(50);
    expect(p.all().at(-1)).toBe(`max(${A})`);
    expect(said()).toContain('Six queries are the most.');
    await press('function', /^min, lowest/);
    await waitFor(() => {
      expect(p.all().at(-1)).toBe(`min(${A})`);
    });
  });
});

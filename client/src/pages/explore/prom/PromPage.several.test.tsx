// unit:prom-several on the page (F5, SRF-030): ticks add a query and take it out, the lists are about the one in hand, and what
// happens to one leaves the others as they are.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../../api/StubApi';
import { ApiError } from '../../../api/types';
import type { RangeResult } from '../../../data/decode';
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
import {
  bodyRows,
  HOUR,
  lastData,
  lastSpec,
  plannedAs,
  range,
  runKey,
  ser,
  setDraft,
  textbox,
  url,
  W0,
} from '../../../test/exploreTestKit';
import { installResizeObserver, resizeAll } from '../../../test/fakeResizeObserver';
import { renderApp } from '../../../test/renderApp';
import {
  alertButton,
  boardButton,
  card,
  field,
  hintOf,
  keys,
  later,
  press,
  row,
  rows,
  search,
  waitText,
} from '../../../test/promPageKit';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  cleanup();
});

describe('unit:prom-several ticks', () => {
  it('one query has no letter, and nothing about others', async () => {
    const p = await page(A);
    await settled(2);
    expect(inHand()).toBeNull();
    expect(document.querySelector('[data-several], [data-query]:not(section)')).toBeNull();
    expect(names()).toEqual(['x', 'y'].reverse());
    expect(p.asked).toHaveLength(1);
  });

  it('add a query with the filters and groups of the one in hand, and take it out', async () => {
    const p = await page(`avg by (service) (${A}{service="checkout"})`);
    await settled(2);
    await row('value', /^service checkout, \d/);
    fireEvent.click(await tick(B));
    await waitFor(() => {
      expect(p.all()).toEqual([
        `avg by (service) (${A}{service="checkout"})`,
        `avg by (service) (${B}{service="checkout"})`,
      ]);
    });
    await settled(4);
    // The new one is in hand; the read of the first isn't made again.
    expect(inHand()).toBe('B');
    expect(keys('metric')[0]).toBe(B);
    expect(p.asked.map((x) => x.q)).toHaveLength(2);
    expect(names().sort()).toEqual(['A · x', 'A · y', 'B · x', 'B · y']);

    const box = await tick(A);
    expect(box).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(box);
    await waitText(p, `avg by (service) (${B}{service="checkout"})`);
    expect(p.all()).toHaveLength(1);
    // B stays B, though its lines need no letter now.
    expect([inHand(), p.params().get('letters')]).toEqual(['B', 'B']);
    await settled(2);
    expect(names().sort()).toEqual(['x', 'y']);
  });

  it('by the space bar too; before there is a metric it is the first', async () => {
    const p = await page();
    const key = async (name: string) => {
      const el = await row('metric', new RegExp(`^${name}, `));
      act(() => {
        el.focus();
      });
      fireEvent.keyDown(el, { key: ' ' });
    };
    await key(A);
    await waitFor(() => {
      expect(p.all()).toHaveLength(1);
    });
    await key(B);
    await waitFor(() => {
      expect(p.all()).toHaveLength(2);
    });
    await key(A);
    await waitFor(() => {
      expect(p.all()).toHaveLength(1);
    });
    expect(p.text()).toContain(B);
  });

  it('the words of a search stay, for the next one', async () => {
    const p = await page(A);
    await settled(2);
    search('metric', 'payments');
    fireEvent.click(await tick(B));
    await waitFor(() => {
      expect(p.all()).toHaveLength(2);
    });
    expect(field('metric')).toHaveValue('payments');
  });

  it('goes in hand also when something was typed and not run', async () => {
    const p = await page(A);
    await settled(2);
    setDraft(`max(${A})`);
    fireEvent.click(await tick(B));
    await waitFor(() => {
      expect(p.all()).toEqual([`max(${A})`, `max(${B})`]);
    });
    await waitFor(() => {
      expect(inHand()).toBe('B');
    });
    expect(textbox()).toHaveValue(`max(${B})`);
  });

  it('a metric that can’t stand in the place of the other begins on its own', async () => {
    const p = await page(`${A} / ${B}`);
    await settled(2);
    fireEvent.click(await tick('checkout_orders_total'));
    await waitFor(() => {
      expect(p.all()).toHaveLength(2);
    });
    expect(p.all()[1]?.replaceAll('$__rate_interval', 'w')).toContain(
      'rate(checkout_orders_total[w])',
    );
  });

  it('the same metric once more, to be filtered in another way', async () => {
    const p = await page(A);
    await settled(2);
    fireEvent.click(button('Copy query A as another one'));
    await waitFor(() => {
      expect(p.all()).toEqual([A, A]);
    });
    await settled(4);
    expect(p.asked).toHaveLength(1);
    await press('label', /^service, /);
    await press('value', /^service checkout, /);
    await waitFor(() => {
      expect(p.all()).toEqual([A, `${A}{service="checkout"}`]);
    });
  });

  it('six are the most, and it says so', async () => {
    const p = await page('a1', more('a2', 'a3', 'a4', 'a5', 'a6'));
    const box = await tick(A);
    expect(box).toHaveAttribute('aria-disabled', 'true');
    expect(box).toHaveAttribute('data-tip', 'Six queries are the most.');
    fireEvent.click(box);
    await later(30);
    expect(p.all()).toHaveLength(6);
  });
});

describe('unit:prom-several add, copy, hide', () => {
  it('Add query gives an empty one to work on, and the chart stays as it is', async () => {
    const p = await page(A, '&vis=line');
    await settled(2);
    fireEvent.click(button('Add query'));
    await waitFor(() => {
      expect(p.all()).toEqual([A, '']);
    });
    await waitFor(() => {
      expect(inHand()).toBe('B');
    });
    expect(textbox()).toHaveValue('');
    // The lists begin anew: no metric is chosen.
    expect(card('metric').querySelector('[data-state="on"]')).toBeNull();
    expect(names().sort()).toEqual(['x', 'y']);
    expect(p.asked).toHaveLength(1);
    await press('metric', new RegExp(`^${B}, `));
    await waitFor(() => {
      expect(p.all()).toEqual([A, B]);
    });
    await settled(4);
    undo();
    undo();
    await waitFor(() => {
      expect(p.all()).toEqual([A]);
      expect(inHand()).toBeNull();
    });
  });

  it('before anything is chosen there is nothing to add to', async () => {
    await page();
    expect(screen.queryByRole('button', { name: 'Add query' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Copy query/ })).toBeNull();
  });

  it('one that is hidden isn’t read, and the others keep their names and colours', async () => {
    const p = await page(A, more(B));
    await settled(4);
    const look = () => {
      const s = lastSpec(p.engine);
      const d = lastData(p.engine);
      const of = s?.kind === 'line' ? s.seriesStyle : undefined;
      return d?.kind === 'series' ? d.series.map((x) => [x.name, of?.[x.key]?.colour]) : [];
    };
    const before = look();
    fireEvent.click(button('Hide query A'));
    await settled(2);
    await waitFor(() => {
      expect(p.params().get('hide')).toBe('A');
    });
    expect(names().sort()).toEqual(['B · x', 'B · y']);
    expect(look()).toEqual(before.filter(([name]) => String(name).startsWith('B')));
    // It is still the one that is worked on, and a refresh leaves it alone.
    expect(inHand()).toBe('A');
    const n = p.asked.length;
    fireEvent.click(button('Refresh now'));
    await later(150);
    expect(p.asked.slice(n).map((x) => x.q)).toEqual([B]);
    fireEvent.click(button('Hide query B'));
    await waitFor(() => {
      expect(screen.getByText(/^All queries are hidden/)).toBeVisible();
    });
    fireEvent.click(button('Show query A'));
    await settled(2);
    undo();
    undo();
    await settled(2);
    expect(p.params().get('hide')).toBe('A');
  });

  it('by keys from anywhere: through them, a new one, the same once more', async () => {
    const p = await page(A, more(B, 'up'));
    await settled(6);
    const key = (code: string, at: Element = document.body) =>
      fireEvent.keyDown(at, { code, key: code, altKey: true, shiftKey: true });
    key('ArrowDown');
    expect(inHand()).toBe('B');
    key('ArrowUp', textbox());
    key('ArrowUp');
    expect(inHand()).toBe('C');
    key('KeyD');
    await waitFor(() => {
      expect(p.all()).toEqual([A, B, 'up', 'up']);
    });
    key('KeyN');
    await waitFor(() => {
      expect(p.all()).toHaveLength(5);
    });
    // The address is there before the page is drawn.
    await waitFor(() => {
      expect(inHand()).toBe('E');
    });
    await waitFor(() => {
      expect(field('metric')).toHaveFocus();
    });
    // An empty one is enough.
    key('KeyN');
    await later(30);
    expect(p.all()).toHaveLength(5);
  });

  it('letters stay when one between them goes, and the next one is new', async () => {
    const p = await page(A, more(B, 'up'));
    await settled(6);
    fireEvent.click(button('Take query B out'));
    await waitFor(() => {
      expect(p.params().get('letters')).toBe('AC');
    });
    await settled(4);
    expect(new Set(names().map((n) => n?.[0]))).toEqual(new Set(['A', 'C']));
    fireEvent.click(button('Add query'));
    await waitFor(() => {
      expect(p.params().get('letters')).toBe('ACD');
    });
    // The address is there before the page is drawn.
    await waitFor(() => {
      expect(inHand()).toBe('D');
    });
  });
});

describe('unit:prom-several which is in hand', () => {
  it('a press on another takes it: lists, functions and text are about that one, nothing is read or run', async () => {
    const p = await page(`sum by (service) (${A})`, more(`max(${B})`));
    await settled(4);
    expect(inHand()).toBe('A');
    const n = p.asked.length;
    const search0 = p.router.state.location.search;
    fireEvent.click(await other('B'));
    expect(inHand()).toBe('B');
    expect(textbox()).toHaveValue(`max(${B})`);
    expect(rows('metric')[0]).toMatch(new RegExp(`^${B}, `));
    expect(document.querySelector('[data-steps] code')?.textContent).toBe('max');
    expect(p.router.state.location.search).toBe(search0);
    expect(p.asked).toHaveLength(n);
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled();
    // And a function goes to it alone.
    await press('function', /^min, lowest/);
    await waitFor(() => {
      expect(p.all()).toEqual([`sum by (service) (${A})`, `min(${B})`]);
    });
    await settled(4);
    await waitFor(() => {
      expect(p.asked.slice(n).map((x) => x.q)).toEqual([`min(${B})`]);
    });
  });

  it('what was typed in the one before runs, and isn’t lost', async () => {
    const p = await page(A, more(B));
    await settled(4);
    setDraft(`${A} + 1`);
    fireEvent.click(await other('B'));
    await waitFor(() => {
      expect(p.all()).toEqual([`${A} + 1`, B]);
    });
    expect(textbox()).toHaveValue(B);
    // Typed away: it is there, with nothing in it.
    fireEvent.click(await other('A'));
    setDraft('');
    fireEvent.click(await other('B'));
    await waitFor(() => {
      expect(p.all()).toEqual(['', B]);
    });
    expect(textbox()).toHaveValue(B);
    await waitFor(() => {
      expect(document.querySelector('[data-query="A"]')).toHaveTextContent('Nothing chosen yet');
    });
    await settled(2);
    expect(names().sort()).toEqual(['x', 'y']);
  });

  it('Undo and Back go through all of them, to the one that changed', async () => {
    const p = await page(A, more(B));
    await settled(4);
    await press('function', /^max, /);
    await waitFor(() => {
      expect(p.all()).toEqual([`max(${A})`, B]);
    });
    fireEvent.click(await other('B'));
    fireEvent.click(await screen.findByRole('button', { name: 'Take query B out' }));
    await waitFor(() => {
      expect(p.all()).toEqual([`max(${A})`]);
    });
    undo();
    await waitFor(() => {
      expect(p.all()).toEqual([`max(${A})`, B]);
    });
    await waitFor(() => {
      expect(inHand()).toBe('B');
    });
    undo();
    await waitFor(() => {
      expect(p.all()).toEqual([A, B]);
    });
    expect(inHand()).toBe('A');
    expect(textbox()).toHaveValue(A);
    await act(() => p.router.navigate(-1));
    await waitFor(() => {
      expect(p.all()).toEqual([`max(${A})`, B]);
    });
    expect(textbox()).toHaveValue(`max(${A})`);
  });

  it('Clear begins anew, and Undo brings all of it back', async () => {
    const p = await page(A, `${more(B)}&cmp=1d&line=5`);
    await settled(4);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => {
      expect([...p.params().keys()].sort()).toEqual(['from', 'refresh', 'to']);
    });
    undo();
    await waitFor(() => {
      expect(p.all()).toEqual([A, B]);
    });
    expect([p.params().get('cmp'), p.params().get('line')]).toEqual(['1d', '5']);
  });

  it('the rate that the server sets goes for one of them alone', async () => {
    const p = await page('a_total', more('b_total'), (q) => ({
      ...range([ser(1, { job: 'x' }, [1, 2])]),
      planned: plannedAs(q, { rateCandidate: true, rateApplied: true }),
    }));
    await settled(2);
    fireEvent.click(await other('B'));
    fireEvent.click(await screen.findByRole('button', { name: 'Take rate out' }));
    await waitFor(() => {
      expect(p.params().get('rateOff')).toBe('B');
    });
    expect(p.params().get('rate')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Take query A out' }));
    await waitFor(() => {
      expect([p.params().get('rate'), p.params().get('rateOff')]).toEqual(['off', null]);
    });
  });
});

describe('unit:prom-several another tenant, by a jump in the history', () => {
  const jump = async (p: Awaited<ReturnType<typeof page>>, q: string, extra = '') => {
    await act(() => p.router.navigate(url(q, extra, 'sandbox')));
    await waitFor(() => {
      expect(p.router.state.location.pathname).toBe('/t/sandbox/query/promql');
    });
    act(() => {
      resizeAll(1000, 240);
    });
  };

  it('begins with its first query, which the field runs and the lists change', async () => {
    const p = await page(A, more(B, `max(${B})`));
    await settled(6);
    fireEvent.click(await other('C'));
    await jump(p, A);
    await settled(2);
    expect(textbox()).toHaveValue(A);
    setDraft(`min(${A})`);
    runKey();
    await waitFor(() => {
      expect(p.all()).toEqual([`min(${A})`]);
    });
    await press('function', /^max, /);
    await waitFor(() => {
      expect(p.all()).toEqual([`max(${A})`]);
    });
  });

  it('also where both ask for the same', async () => {
    const p = await page(A, more(B));
    await settled(4);
    fireEvent.click(await other('B'));
    await jump(p, A, more(B));
    await waitFor(() => {
      expect(inHand()).toBe('A');
    });
    expect(textbox()).toHaveValue(A);
  });
});

describe('unit:prom-several what was typed goes with the tenant', () => {
  it('also where the other one asks for the same', async () => {
    const p = await page(A);
    await settled(2);
    setDraft(`min(${A})`);
    await act(() => p.router.navigate(url(A, '', 'sandbox')));
    await waitFor(() => {
      expect(textbox()).toHaveValue(A);
    });
    await press('function', /^max, /);
    await waitFor(() => {
      expect(p.all()).toEqual([`max(${A})`]);
    });
    undo();
    await waitFor(() => {
      expect(p.all()).toEqual([A]);
    });
    // The address is there before the page is drawn.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled();
    });
  });
});

describe('unit:prom-several numbers', () => {
  const tiles = (p: Awaited<ReturnType<typeof page>>) => {
    const d = lastData(p.engine);
    return d?.kind === 'stats' ? d.tiles.length : d?.kind;
  };

  it('a line shown alone whose query is hidden leaves all tiles of the others', async () => {
    const p = await page(A, `${more(B)}&vis=stat`);
    await settled(4);
    fireEvent.click(await screen.findByRole('button', { name: 'B · {job="x"}' }));
    await waitFor(() => {
      expect(tiles(p)).not.toBe(4);
    });
    fireEvent.click(button('Hide query B'));
    await settled(2);
    await waitFor(() => {
      expect(tiles(p)).toBe(2);
    });
  });

  it('says how many of them there is room for', async () => {
    const many = (n: number) =>
      range(Array.from({ length: n }, (_, i) => ser(i + 1, { job: `j${String(i)}` }, [i, i])));
    // Only a top that is chosen for each moment has so many.
    const top = 'topk(300, up)';
    const p = await page(top, '&vis=stat', (q) => ({
      ...many(q === top ? 450 : 3),
      planned: plannedAs(q),
    }));
    await waitFor(() => {
      expect(tiles(p)).toBe(400);
    });
    expect(document.querySelector('[data-coverage-meter]')).toHaveTextContent('400 of 450');
    setDraft(B);
    runKey();
    await settled(3);
    expect(document.querySelector('[data-coverage-meter]')).toBeNull();
  });
});

describe('unit:prom-several a line of another query', () => {
  const pick = (p: Awaited<ReturnType<typeof page>>, key: string) => {
    act(() => {
      p.engine.frames.at(-1)?.emit('select', {
        source: 'pointer',
        item: { kind: 'point', key, tMs: W0, value: 1 },
      });
    });
  };
  const lines = (p: Awaited<ReturnType<typeof page>>) => {
    const d = lastData(p.engine);
    return d?.kind === 'series' ? d.series : [];
  };

  it('the Inspector shows its own query, and filters that one', async () => {
    const p = await page(A, more(B));
    await settled(4);
    const b = lines(p).find((s) => s.name === 'B · {job="y"}');
    pick(p, b?.key ?? '');
    const only = await screen.findByRole('button', { name: /^Only .*y/ });
    expect(document.querySelector('[data-inspector]') ?? document.body).toHaveTextContent(B);
    fireEvent.click(only);
    await waitFor(() => {
      expect(inHand()).toBe('B');
    });
    expect(p.all()[0]).toBe(A);
  });

  it('one of an earlier time isn’t inspected', async () => {
    const p = await page(A, '&cmp=1d');
    await waitFor(() => {
      expect(lines(p)).toHaveLength(4);
    });
    pick(p, lines(p)[2]?.key ?? '');
    await later(30);
    expect(screen.queryByRole('button', { name: /^Only / })).toBeNull();
    pick(p, lines(p)[0]?.key ?? '');
    expect(await screen.findByRole('button', { name: /^Only .*x/ })).toBeVisible();
  });
});

describe('unit:prom-several one that fails', () => {
  const FAILS = new ApiError('queryInvalid', 'unclosed left parenthesis');

  it('leaves the others, and says so beside its text', async () => {
    await page(A, more('sum(b', B), (q) => (q === 'sum(b' ? FAILS : null));
    await settled(4);
    const mine = document.querySelector('[data-query="B"]');
    expect(within(mine as HTMLElement).getByRole('alert')).toHaveTextContent(
      'unclosed left parenthesis',
    );
    expect(new Set(names().map((n) => n?.[0]))).toEqual(new Set(['A', 'C']));
  });

  it('in hand it says so under the text, and its last lines go', async () => {
    const p = await page(A, more(B), (q) => (q === 'sum(b' ? FAILS : null));
    await settled(4);
    setDraft('sum(b');
    runKey();
    await waitFor(() => {
      expect(p.all()).toEqual(['sum(b', B]);
    });
    await settled(2);
    expect(names().every((n) => n?.startsWith('B'))).toBe(true);
    expect(screen.getByRole('alert')).toHaveTextContent('unclosed left parenthesis');
  });

  it('one without series, and one that wasn’t asked for', async () => {
    await page(A, more(B, '{service="checkout"}'), (q) =>
      q === B ? { ...range([]), planned: plannedAs(q) } : null,
    );
    await settled(2);
    await waitFor(() => {
      expect(document.querySelector('[data-query="B"]')).toHaveTextContent(
        'No series for this time.',
      );
    });
    expect(document.querySelector('[data-query="C"]')).toHaveTextContent('It has no metric');
  });

  it('a new text lets go of its own read only', async () => {
    const p = await page(A, more(B), () => new Promise<RangeResult>(() => undefined));
    await waitFor(() => {
      expect(p.asked).toHaveLength(2);
    });
    setDraft(`${A} + 1`);
    runKey();
    await waitFor(() => {
      expect(p.asked).toHaveLength(3);
    });
    expect(p.asked.map((x) => x.signal?.aborted)).toEqual([true, false, false]);
  });
});

describe('unit:compare-run on the page', () => {
  const DAY = 24 * HOUR;
  const dashed = (engine: Parameters<typeof lastData>[0]) => {
    const [d, s] = [lastData(engine), lastSpec(engine)];
    if (d?.kind !== 'series' || s?.kind !== 'line') return [];
    return d.series.filter((x) => s.seriesStyle?.[x.key]?.own?.dash != null).map((x) => x.name);
  };

  it('one query with its yesterday is two reads, and a refresh two more', async () => {
    const p = await page(A);
    await settled(2);
    search('function', 'yesterday');
    await press('function', /^earlier, /);
    await waitFor(() => {
      expect(dashed(p.engine)).toEqual(['{job="x"} · 1d earlier', '{job="y"} · 1d earlier']);
    });
    expect(p.params().get('cmp')).toBe('1d');
    expect(p.asked.map((x) => [x.q, x.fromMs - W0])).toEqual([
      [A, 0],
      [A, -DAY],
    ]);
    // The table has the lines now.
    expect(bodyRows()).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    await later(200);
    expect(p.asked.slice(2).map((x) => x.fromMs - W0)).toEqual([0, -DAY]);
    expect(dashed(p.engine)).toHaveLength(2);
  });

  it('another time is one read, and the one before is let go', async () => {
    const p = await page(A, '&cmp=1d', (_q, from) =>
      from === W0 - DAY ? new Promise<RangeResult>(() => undefined) : null,
    );
    await waitFor(() => {
      expect(p.asked).toHaveLength(2);
    });
    fireEvent.click(await screen.findByRole('button', { name: /^How much earlier: / }));
    fireEvent.click(await screen.findByRole('option', { name: '7d' }));
    await waitFor(() => {
      expect(dashed(p.engine)).toContain('{job="x"} · 7d earlier');
    });
    expect(p.asked).toHaveLength(3);
    expect(p.asked[1]?.signal?.aborted).toBe(true);
    // Out again it reads nothing.
    fireEvent.click(await screen.findByRole('button', { name: 'Take earlier out' }));
    await waitFor(() => {
      expect(dashed(p.engine)).toEqual([]);
    });
    expect(p.asked).toHaveLength(3);
    undo();
    await waitFor(() => {
      expect(p.params().get('cmp')).toBe('7d');
    });
  });

  it('says when there was no data then, and when it couldn’t be read', async () => {
    let fails = true;
    const p = await page(A, '&cmp=1d', (q, from) => {
      if (from === W0) return null;
      if (fails) return new ApiError('unavailable', 'down');
      return { ...range([]), planned: plannedAs(q) };
    });
    const note = () => document.querySelector('[data-earlier-note]');
    await waitFor(() => {
      expect(note()).toHaveTextContent('The lines of 1d earlier couldn’t be read.');
    });
    await settled(2);
    fails = false;
    fireEvent.click(within(note() as HTMLElement).getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(note()).toHaveTextContent('There is no data of 1d earlier.');
    });
    expect(p.asked).toHaveLength(3);
  });

  it('doesn’t say that there was no data while one of them couldn’t be read again', async () => {
    let fails = false;
    const p = await page(A, `${more(B)}&cmp=1d`, (q, from) => {
      if (q === A) return fails ? new ApiError('unavailable', 'down') : null;
      return from === W0 ? null : { ...range([]), planned: plannedAs(q) };
    });
    const note = () => document.querySelector('[data-earlier-note]');
    await waitFor(() => {
      expect(note()).toHaveTextContent('2 of 4 lines had no data 1d earlier.');
    });
    fails = true;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    await waitFor(() => {
      expect(p.asked.filter((x) => x.q === B && x.fromMs !== W0)).toHaveLength(2);
    });
    await later(200);
    expect(dashed(p.engine)).toHaveLength(2);
    expect(note()).toHaveTextContent('2 of 4 lines had no data 1d earlier.');
  });

  it('is of every query, each with its own', async () => {
    const p = await page(A, `${more(B)}&cmp=1d`);
    await waitFor(() => {
      expect(dashed(p.engine)).toHaveLength(4);
    });
    expect(p.asked).toHaveLength(4);
    expect(document.querySelector('[data-step="earlier"]')).toHaveTextContent('for all queries');
  });

  it('is not read for a chart that can’t show it, which says so', async () => {
    const p = await page(A, '&cmp=1d&vis=bars');
    await settled(2);
    await later(50);
    expect(p.asked).toHaveLength(1);
    expect(document.querySelector('[data-step="earlier"]')).toHaveTextContent(
      'shows on a line chart only',
    );
  });

  it('a limit begins at the last value, is typed over, and is a step', async () => {
    const p = await page(A);
    await settled(2);
    search('function', 'limit');
    await press('function', /^limit, /);
    await waitFor(() => {
      expect(p.params().get('line')).toBe('24');
    });
    const at = () =>
      (lastSpec(p.engine) as { thresholds?: { value: number }[] }).thresholds?.[0]?.value;
    await waitFor(() => {
      expect(at()).toBe(24);
    });
    const field = screen.getByRole('textbox', { name: 'Where the limit is' });
    fireEvent.change(field, { target: { value: 'high' } });
    expect(field).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(field, { target: { value: '30' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => {
      expect(at()).toBe(30);
    });
    undo();
    await waitFor(() => {
      expect(p.params().get('line')).toBe('24');
    });
    expect(p.asked).toHaveLength(1);
  });
});

describe('unit:prom-several what goes along to an alert and a board', () => {
  it('says which query an alert is about, and that yesterday stays', async () => {
    const p = await page(A, `${more(B)}&cmp=1d&line=7`);
    await settled(4);
    fireEvent.click(await other('B'));
    expect(hintOf(alertButton())).toContain('An alert is about one query: B');
    expect(hintOf(alertButton())).toContain('1d earlier stay here');
    // The page of the rule takes it out of the entry.
    const states: unknown[] = [];
    p.router.subscribe((x) => void states.push(x.location.state));
    fireEvent.click(alertButton());
    await waitFor(() => {
      expect(p.router.state.location.pathname).toContain('/alerts/rules/new');
    });
    const [state] = states.filter((x) => typeof x === 'object' && x !== null && 'prefill' in x);
    expect(state).toMatchObject({ prefill: { query: B, threshold: 7 } });
  });

  it('an alert from a tile is about its line', async () => {
    const p = await page(A, `${more(B)}&vis=stat`);
    await settled(4);
    fireEvent.click(await screen.findByRole('button', { name: /^B · .*"y"}: / }));
    const states: unknown[] = [];
    p.router.subscribe((x) => void states.push(x.location.state));
    // Of the Inspector, not of the page.
    const alert = await waitFor(() => {
      const all = screen.getAllByRole('button', { name: 'Create alert' });
      const own = all.find((b) => b.closest('[data-bar-actions]') === null);
      expect(own).toBeDefined();
      return own as HTMLElement;
    });
    fireEvent.click(alert);
    await waitFor(() => {
      expect(states.some((x) => typeof x === 'object' && x !== null && 'prefill' in x)).toBe(true);
    });
    const state = states.find((x) => typeof x === 'object' && x !== null && 'prefill' in x);
    expect(state).toMatchObject({ prefill: { query: B, series: { labels: { job: 'y' } } } });
    expect((state as { prefill: object }).prefill).toHaveProperty('threshold');
  });

  it('a panel gets those that are shown; an empty one can’t be alerted of', async () => {
    const p = await page('a1', `${more('a2', '')}&letters=BEF&hide=E`);
    await settled(2);
    fireEvent.click(await other('F'));
    expect(hintOf(alertButton())).toContain('Query F has nothing chosen yet.');
    expect(alertButton()).toHaveAttribute('aria-disabled', 'true');
    expect(hintOf(boardButton())).toContain('A panel gets the queries that are shown.');
    expect(hintOf(boardButton())).not.toContain('letters A to D');
    fireEvent.click(button('Show query E'));
    await settled(4);
    expect(hintOf(boardButton())).toContain('letters A to D');
    expect(p.all()).toHaveLength(3);
  });

  it('why there can’t be one is said under the query too, for who has no pointer to rest on it', async () => {
    await page('a1', `${more('a2', '')}&letters=BEF&hide=E`);
    await settled(2);
    fireEvent.click(await other('F'));
    const note = () => document.querySelector('[data-save-notes]');
    // By touch it is there at once (the style sheet shows it), else as soon as the button is pressed.
    expect(note()).toHaveTextContent('Query F has nothing chosen yet.');
    expect(note()).toHaveTextContent('A panel gets the queries that are shown.');
    expect(note()).not.toHaveAttribute('data-told');
    fireEvent.click(alertButton());
    expect(note()).toHaveAttribute('data-told');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('five don’t go on a panel; one query has nothing to say', async () => {
    await page('a1', more('a2', 'a3', 'a4', 'a5'));
    await settled(10);
    expect(hintOf(boardButton())).toContain('A panel holds four queries');
    expect(boardButton()).toHaveAttribute('aria-disabled', 'true');
    cleanup();
    await page(A);
    await settled(2);
    expect(hintOf(boardButton())).toBe('');
    expect(hintOf(alertButton())).toBe('');
  });
});

describe('unit:compare-run through the store of ranges', () => {
  it('the scope that the first answer brings doesn’t read the earlier time twice', async () => {
    const api = new StubApi();
    const real = api.queryRange.bind(api);
    const asked: number[] = [];
    vi.spyOn(api, 'queryRange').mockImplementation(async (t, req, signal) => {
      asked.push(req.fromMs);
      return { ...(await real(t, req, signal)), scope: { epoch: 'e1', seq: 1 } };
    });
    renderApp(url(A, '&cmp=1d&vis=line'), { api });
    await screen.findByRole('heading', { level: 2, name: 'Result' });
    act(() => {
      resizeAll(1000, 240);
    });
    await waitFor(() => {
      expect(asked.length).toBeGreaterThan(1);
    });
    await later(500);
    const then = asked.filter((from) => from < W0 - 12 * HOUR);
    expect(then).toHaveLength(1);
  });
});

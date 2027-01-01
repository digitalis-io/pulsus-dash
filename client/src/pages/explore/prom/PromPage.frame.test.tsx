// unit:query-frame (SRF-093): the skeleton of a query page, with the metrics page in it: its lists as sections that fold, its
// keys, what is chosen in each for a screen reader, and the sheet of a phone.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import {
  card,
  type Card,
  field,
  openProm,
  press,
  row,
  search,
  steps,
  waitText,
} from '../../../test/promPageKit';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));

const Q = 'sum by (route) (rate(http_requests_total{service="checkout",route!="/health"}[5m]))';

beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const key = (k: string, at: Element = document.body, o: Partial<KeyboardEventInit> = {}) =>
  fireEvent.keyDown(at, { key: k, ...o });
const text = () => screen.findByRole('textbox', { name: 'PromQL query' });
const all = () => screen.getByRole('textbox', { name: /^Search metrics, labels/ });
const LISTS = ['metric', 'label', 'value'] as const;
const arrow = (kind: Card) =>
  card(kind).querySelector<HTMLElement>('button[aria-expanded]') as HTMLElement;
/** Which of the lists are folded. */
const folded = () => LISTS.filter((k) => arrow(k).getAttribute('aria-expanded') === 'false');

describe('unit:query-frame folding', () => {
  it('each list folds by its arrow, is still so on the next visit, and the query stays', async () => {
    await openProm(Q);
    expect(folded()).toEqual([]);
    fireEvent.click(arrow('label'));
    expect(folded()).toEqual(['label']);
    expect(within(card('label')).queryByRole('grid')).toBeNull();
    expect(within(card('value')).getByRole('grid')).toBeVisible();
    expect(await text()).toBeVisible();
    cleanup();
    await openProm(Q);
    expect(folded()).toEqual(['label']);
    fireEvent.click(arrow('label'));
    expect(folded()).toEqual([]);
  });

  it('the key folds all, or opens them again; the focus of a row goes to its arrow', async () => {
    await openProm(Q);
    const route = await row('label', /^route, /);
    act(() => {
      route.focus();
    });
    key('\\', route);
    expect(folded()).toEqual([...LISTS]);
    expect(arrow('label')).toHaveFocus();
    key('\\', arrow('label'));
    expect(folded()).toEqual([]);
  });

  it('what is looked for shows: by the search over all lists, and by that of a folded one', async () => {
    await openProm();
    key('\\');
    expect(folded()).toEqual([...LISTS]);
    fireEvent.change(all(), { target: { value: 'flight' } });
    expect(folded()).toEqual([]);
    key('ArrowDown', all());
    await waitFor(() => {
      expect(card('metric').contains(document.activeElement)).toBe(true);
    });
    fireEvent.change(all(), { target: { value: '' } });
    expect(folded()).toEqual([...LISTS]);
    search('metric', 'flight');
    expect(folded()).toEqual(['label', 'value']);
  });
});

describe('unit:query-frame keys', () => {
  it('write in a text field, and nothing else', async () => {
    const p = await openProm(Q);
    for (const at of [all(), field('metric'), await text()])
      for (const k of ['\\', '/', 'x', 'g']) key(k, at);
    expect(folded()).toEqual([]);
    expect(p.text()).toBe(Q);
  });

  it('a backslash that needs AltGr is one too; with Ctrl or Alt it is the browser’s', async () => {
    await openProm();
    key('\\', document.body, { ctrlKey: true });
    key('\\', document.body, { altKey: true });
    expect(folded()).toEqual([]);
    key('\\', document.body, { ctrlKey: true, altKey: true, modifierAltGraph: true });
    expect(folded()).toEqual([...LISTS]);
  });

  it('/ goes to the search; Undo and Redo work, also folded', async () => {
    const p = await openProm('up');
    key('/');
    expect(all()).toHaveFocus();
    await press('function', /^max, /);
    await waitText(p, 'max(up)');
    key('\\');
    key('z', document.body, { ctrlKey: true });
    await waitText(p, 'up');
    key('Z', document.body, { ctrlKey: true, shiftKey: true });
    await waitText(p, 'max(up)');
  });
});

describe('unit:query-frame what stands where', () => {
  it('each list says its choice to a screen reader', async () => {
    await openProm(Q);
    const says = { metric: 'http_requests_total', label: 'by route' } as const;
    for (const k of ['metric', 'label'] as const)
      expect(card(k)).toHaveAccessibleDescription(says[k]);
    expect(card('value')).toHaveAccessibleDescription('service is checkout, route is not /health');
  });

  it('the functions have a list that opens with its button and closes after a press', async () => {
    const p = await openProm('up');
    fireEvent.click(within(steps()).getByRole('button', { name: 'Function' }));
    const box = await screen.findByRole('dialog', { name: 'Functions' });
    fireEvent.click(within(box).getByRole('button', { name: /^max, / }));
    await waitText(p, 'max(up)');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Functions' })).toBeNull();
    });
    expect(steps()).toHaveTextContent('max');
  });

  it('by keys: from the search of the functions into their list, and back', async () => {
    await openProm('up');
    const find = field('function');
    fireEvent.change(find, { target: { value: 'highest' } });
    key('ArrowDown', find);
    const list = card('function');
    expect(list.querySelector('[data-key="max"] [data-main]')).toHaveFocus();
    key('ArrowUp', document.activeElement as Element);
    expect(find).toHaveFocus();
  });

  it('the list of functions opens with its search ready to type in', async () => {
    await openProm('up');
    fireEvent.click(within(steps()).getByRole('button', { name: 'Function' }));
    await waitFor(() => {
      expect(screen.getByRole('searchbox', { name: 'Find a function' })).toHaveFocus();
    });
  });

  it('the focus goes on where what was pressed is gone', async () => {
    const { user } = await openProm(Q);
    await user.click(screen.getByRole('button', { name: 'Same family and other metrics' }));
    const inList = (kind: Card) => () => {
      expect(card(kind).contains(document.activeElement)).toBe(true);
    };
    await waitFor(inList('metric'));
    await user.click(
      await within(card('value')).findByRole('button', { name: 'Values of every label' }),
    );
    await waitFor(inList('value'));
    // A function that the search over everything has found goes with its list.
    await user.type(all(), 'highest few');
    await user.click(await row('function', /^topk, /));
    await waitFor(() => {
      expect(all()).toHaveFocus();
    });
  });

  it('a board’s filters stand over the query, also folded', async () => {
    await openProm(Q, { extra: '&f=env%3Dprod' });
    const filters = screen.getByRole('list', { name: 'Label filters' });
    const isBefore = () =>
      filters.compareDocumentPosition(all()) & Node.DOCUMENT_POSITION_FOLLOWING;
    expect(isBefore()).not.toBe(0);
    key('\\');
    expect(filters).toBeVisible();
    expect(isBefore()).not.toBe(0);
  });
});

describe('unit:query-frame with little room', () => {
  it('the lists are a sheet, which a button opens, and so does Enter in the search', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('width <'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    const { user } = await openProm(Q, { isNarrow: true });
    expect(document.querySelector('[data-tray]')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Lists' }));
    const sheet = await screen.findByRole('dialog', { name: 'Lists' });
    expect(within(sheet).getByRole('region', { name: 'Metrics' })).toBeVisible();
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Lists' })).toBeNull();
    });
    // One more query by the keys: its metric is looked for over the page, as the lists are out of sight.
    fireEvent.keyDown(document.body, { code: 'KeyN', key: 'KeyN', altKey: true, shiftKey: true });
    await waitFor(() => {
      expect(all()).toHaveFocus();
    });
    fireEvent.change(all(), { target: { value: 'flight' } });
    key('Enter', all());
    expect(await screen.findByRole('dialog', { name: 'Lists' })).toBeVisible();
  });
});

// unit:query-frame (SRF-093): the frame of a query page, with the metrics page in it: what is chosen in each column, the
// columns folded to a strip and back with the focus kept, its keys, the order of the actions and the tabs of a phone.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { card, openProm, press, row, waitText } from '../../../test/promPageKit';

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
const strip = () => screen.queryByRole('group', { name: 'The columns, folded' });
const part = (name: RegExp) => screen.getByRole('button', { name });
const isFolded = () => strip() !== null;
const fold = () => screen.getByRole('button', { name: 'Fold the columns' });

describe('unit:query-frame folding', () => {
  it('leaves the four heads, each with what is chosen in it', async () => {
    await openProm(Q);
    expect(isFolded()).toBe(false);
    fireEvent.click(fold());
    expect(
      within(strip() as HTMLElement)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual([
      'Metrics http_requests_total',
      'Labels by route',
      'Values service is checkout, route is not /health',
      'Functions rate, sum',
    ]);
    for (const k of ['metric', 'label', 'value', 'function'] as const)
      expect(card(k)).not.toBeVisible();
    // The query and its text stay.
    expect(screen.getByRole('textbox', { name: 'PromQL query' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Open the columns' }));
    expect(isFolded()).toBe(false);
    expect(card('metric')).toBeVisible();
  });

  it('says what there is before anything is chosen', async () => {
    await openProm();
    fireEvent.click(fold());
    expect(
      within(strip() as HTMLElement)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Metrics none yet', 'Labels not grouped', 'Values any', 'Functions none']);
  });

  it('follows the query, and is still so on the next visit', async () => {
    const p = await openProm(Q);
    fireEvent.click(fold());
    await act(async () => {
      await p.router.navigate(
        `/t/demo/query/promql?q=${encodeURIComponent('max(up{job=~"a.*"})')}`,
      );
    });
    await waitFor(() => {
      expect(part(/^Values /)).toHaveTextContent('Values job starts with a');
    });
    expect(part(/^Functions /)).toHaveTextContent('Functions max');
    cleanup();
    await openProm(Q);
    expect(isFolded()).toBe(true);
  });

  it('by its key keeps the focus with the column, there and back', async () => {
    await openProm(Q);
    const route = await row('label', /^route, /);
    act(() => {
      route.focus();
    });
    key('\\', route);
    expect(part(/^Labels /)).toHaveFocus();
    key('\\', part(/^Labels /));
    expect(isFolded()).toBe(false);
    await waitFor(() => {
      expect(card('label').contains(document.activeElement)).toBe(true);
    });
    expect(route).toHaveFocus();
  });

  it('a press on a part opens the columns and goes there', async () => {
    await openProm(Q);
    fireEvent.click(fold());
    fireEvent.click(part(/^Values /));
    expect(isFolded()).toBe(false);
    await waitFor(() => {
      expect(card('value').contains(document.activeElement)).toBe(true);
    });
  });

  it('the button keeps the focus, and a press elsewhere isn’t moved', async () => {
    await openProm(Q);
    const button = fold();
    act(() => {
      button.focus();
    });
    fireEvent.click(button);
    expect(screen.getByRole('button', { name: 'Open the columns' })).toHaveFocus();
  });

  it('what is looked for shows, so the columns open', async () => {
    await openProm();
    fireEvent.click(fold());
    const all = screen.getByRole('textbox', { name: /^Search metrics, labels/ });
    fireEvent.change(all, { target: { value: 'flight' } });
    expect(isFolded()).toBe(false);
    key('ArrowDown', all);
    await waitFor(() => {
      expect(card('metric').contains(document.activeElement)).toBe(true);
    });
  });

  it('from the field of the text, Escape goes to the strip when there are no lists', async () => {
    await openProm(Q);
    fireEvent.click(fold());
    const text = screen.getByRole('textbox', { name: 'PromQL query' });
    act(() => {
      text.focus();
    });
    key('Escape', text);
    expect(part(/^Metrics /)).toHaveFocus();
  });
});

describe('unit:query-frame keys', () => {
  it('write in a text field, and nothing else', async () => {
    const p = await openProm(Q);
    const all = screen.getByRole('textbox', { name: /^Search metrics, labels/ });
    const own = card('metric').querySelector('[data-tray-search]') as HTMLElement;
    for (const field of [all, own, screen.getByRole('textbox', { name: 'PromQL query' })])
      for (const k of ['\\', '/', 'x', 'g']) key(k, field);
    expect(isFolded()).toBe(false);
    expect(p.text()).toBe(Q);
  });

  it('a backslash that needs AltGr is one too; with Ctrl or Alt it is the browser’s', async () => {
    await openProm();
    key('\\', document.body, { ctrlKey: true });
    key('\\', document.body, { altKey: true });
    expect(isFolded()).toBe(false);
    key('\\', document.body, { ctrlKey: true, altKey: true, modifierAltGraph: true });
    expect(isFolded()).toBe(true);
  });

  it('Undo and Redo, also folded', async () => {
    const p = await openProm('up');
    await press('function', /^max, /);
    await waitText(p, 'max(up)');
    fireEvent.click(fold());
    key('z', document.body, { ctrlKey: true });
    await waitText(p, 'up');
    key('Z', document.body, { ctrlKey: true, shiftKey: true });
    await waitText(p, 'max(up)');
  });
});

describe('unit:query-frame what stands where', () => {
  it('each column says its choice to a screen reader', async () => {
    await openProm(Q);
    expect(screen.getByRole('region', { name: 'Labels' })).toHaveAccessibleDescription('by route');
  });

  it('a board’s filters stand between the search and the columns, also folded', async () => {
    await openProm(Q, { extra: '&f=env%3Dprod' });
    const filters = screen.getByRole('list', { name: 'Label filters' });
    const isBetween = () => {
      const all = screen.getByRole('textbox', { name: /^Search metrics, labels/ });
      const after = strip() ?? card('metric');
      const follows = Node.DOCUMENT_POSITION_FOLLOWING;
      return (
        (all.compareDocumentPosition(filters) & follows) !== 0 &&
        (filters.compareDocumentPosition(after) & follows) !== 0
      );
    };
    expect(isBetween()).toBe(true);
    fireEvent.click(fold());
    expect(filters).toBeVisible();
    expect(isBetween()).toBe(true);
  });
});

describe('unit:query-frame on a phone', () => {
  it('has four tabs with what is chosen, one column at a time, and doesn’t fold', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('width <'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    localStorage.setItem('pulsus-dash.queryFolded', '1');
    await openProm(Q);
    const tabs = within(screen.getByRole('radiogroup', { name: 'What to choose' }));
    expect(tabs.getAllByRole('radio').map((b) => b.textContent)).toEqual([
      'Metrics http_requests_total',
      'Labels by route',
      'Values service is checkout, route is not /health',
      'Functions rate, sum',
    ]);
    expect(document.querySelectorAll('[data-tray]')).toHaveLength(1);
    fireEvent.click(tabs.getByRole('radio', { name: /^Values/ }));
    expect(card('value')).toBeVisible();
    key('\\');
    expect(card('value')).toBeVisible();
  });
});

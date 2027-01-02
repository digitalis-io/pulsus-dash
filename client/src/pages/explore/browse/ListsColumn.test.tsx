/** `unit:lists-width` (SRF-093): the lists of the query pages are as wide as somebody makes them, one width for all pages. */
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { ListsColumn } from './ListsColumn';
import { ListSection } from './ListSection';
import { LISTS_KEY, LISTS_USUAL, setListsWidth, widthOfLists } from './listsWidth';

/** The width of the page, where it says one. */
let page = 0;
let isNarrow = false;
vi.mock('../../../explore/query/useNarrow', () => ({ useNarrow: () => isNarrow }));

/** The width of the column at which each name is whole: nothing is laid out here. */
let whole: Record<string, number> = {};
const columnOf = (e: Element | null) =>
  Number(e?.closest('aside')?.style.getPropertyValue('--lists-width') ?? 0);
const cutOf = (e: Element) => Math.max(0, (whole[e.textContent] ?? 0) - columnOf(e));
const isName = (e: Element) => e.hasAttribute('data-name');

beforeEach(() => {
  setListsWidth({ own: LISTS_USUAL, fit: null });
  localStorage.clear();
  isNarrow = false;
  page = 0;
  installResizeObserver();
  whole = {};
  HTMLElement.prototype.setPointerCapture = vi.fn();
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return isName(this) ? 100 : this.hasAttribute('data-page') ? page : 0;
  });
  vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
    return isName(this) ? 100 + cutOf(this) : 0;
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return new DOMRect(0, 0, columnOf(this), 500);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (HTMLElement.prototype as Partial<HTMLElement>).setPointerCapture;
});

const cutShort = (e: HTMLElement | null) => {
  e?.style.setProperty('text-overflow', 'ellipsis');
};
const Name = ({ text, ...part }: { readonly text: string } & Record<`data-${string}`, string>) => (
  <span data-name="" ref={cutShort} {...part}>
    {text}
  </span>
);
const search = { label: 'Find', hint: 'Find', value: '', onChange: () => undefined };
function draw(label = 'Fields') {
  return render(
    <ListsColumn label={label}>
      <ListSection hue={1} isFirst title="First" search={search}>
        <Name text="short" />
        <Name text="long" />
      </ListSection>
      <ListSection hue={2} title="Second" search={search}>
        <i />
      </ListSection>
    </ListsColumn>,
  );
}
const edge = () => screen.getByRole('separator', { name: 'Width of the lists' });
const button = () => screen.getByRole('button', { name: 'Show whole names' });
const width = () => Number(edge().getAttribute('aria-valuenow'));
const kept = () => JSON.parse(localStorage.getItem(LISTS_KEY) ?? 'null') as unknown;
const settled = () => act(() => new Promise((r) => setTimeout(r, 60)));

describe('unit:lists-width', () => {
  it('is the usual width at first, and what was chosen after that, on every page', () => {
    draw('Fields');
    expect(width()).toBe(LISTS_USUAL);
    expect(edge().closest('aside')?.style.getPropertyValue('--lists-width')).toBe('336');
    fireEvent.keyDown(edge(), { key: 'ArrowRight' });
    expect(width()).toBe(344);
    cleanup();
    // Another page.
    draw('Metrics');
    expect(width()).toBe(344);
  });

  it('is there again when the page is opened anew', async () => {
    localStorage.setItem(LISTS_KEY, '{"own":444,"fit":null}');
    vi.resetModules();
    const { useListsWidth } = await import('./listsWidth');
    const { result } = renderHook(() => useListsWidth());
    expect(result.current).toEqual({ own: 444, fit: null });
  });

  it('dragged, it is kept where the edge was let go, and a drag that is taken away leaves nothing', () => {
    draw();
    // In the gap behind the column, 5 px beside its edge.
    fireEvent.pointerDown(edge(), { button: 0, clientX: 341 });
    fireEvent.pointerMove(edge(), { clientX: 405 });
    expect(width()).toBe(400);
    expect(kept()).toBeNull();
    fireEvent.pointerUp(edge(), { clientX: 405 });
    expect(width()).toBe(400);
    expect(kept()).toEqual({ own: 400, fit: null });
    fireEvent.pointerDown(edge(), { button: 0, clientX: 400 });
    fireEvent.pointerMove(edge(), { clientX: 9999 });
    expect(width()).toBe(640);
    fireEvent.pointerCancel(edge());
    expect(width()).toBe(400);
    expect(kept()).toEqual({ own: 400, fit: null });
  });

  it('a drag that is taken away goes back to the width before it, also where nothing is kept', () => {
    draw();
    fireEvent.keyDown(edge(), { key: 'End' });
    fireEvent.keyDown(edge(), { key: 'ArrowLeft' });
    localStorage.clear();
    // Without a move there is nothing to go back from.
    fireEvent.pointerDown(edge(), { button: 0, clientX: 632 });
    fireEvent.pointerCancel(edge());
    expect(width()).toBe(632);
    fireEvent.pointerDown(edge(), { button: 0, clientX: 632 });
    fireEvent.pointerMove(edge(), { clientX: 300 });
    fireEvent.pointerMove(edge(), { clientX: 320 });
    expect(width()).toBe(320);
    fireEvent.pointerCancel(edge());
    expect(width()).toBe(632);
  });

  it('a column that goes away in the middle of a drag leaves nothing of it for the next one', () => {
    draw();
    fireEvent.pointerDown(edge(), { button: 0, clientX: 336 });
    fireEvent.pointerMove(edge(), { clientX: 500 });
    cleanup();
    draw();
    expect(width()).toBe(336);
    fireEvent.keyDown(edge(), { key: 'End' });
    cleanup();
    draw();
    fireEvent.pointerDown(edge(), { button: 0, clientX: 640 });
    fireEvent.pointerCancel(edge());
    expect(width()).toBe(640);
  });

  it('with nothing cut the button changes nothing, and the own width is there after it', () => {
    draw();
    fireEvent.keyDown(edge(), { key: 'End' });
    for (const isWhole of ['true', 'false', 'true', 'false']) {
      fireEvent.click(button());
      expect(button()).toHaveAttribute('aria-pressed', isWhole);
      expect(width()).toBe(640);
    }
    expect(kept()).toEqual({ own: 640, fit: null });
  });

  it('the button, a double click and Enter show names whole, and the own width again', async () => {
    whole = { long: 400 };
    draw();
    expect(screen.getAllByRole('button', { name: 'Show whole names' })).toHaveLength(1);
    for (const flip of [
      () => fireEvent.click(button()),
      () => fireEvent.doubleClick(edge()),
      () => fireEvent.keyDown(edge(), { key: 'Enter' }),
    ]) {
      flip();
      await settled();
      expect(button()).toHaveAttribute('aria-pressed', 'true');
      expect(width()).toBe(402);
      flip();
      expect(button()).toHaveAttribute('aria-pressed', 'false');
      expect(width()).toBe(336);
    }
  });

  it('whole names grow with longer ones that come into sight, and never shrink by themselves', async () => {
    whole = { long: 400 };
    const { container } = draw();
    const redraw = async () => {
      container.querySelector('i')?.append(document.createElement('b'));
      await settled();
    };
    fireEvent.click(button());
    whole = { long: 430 };
    await redraw();
    expect(width()).toBe(432);
    whole = { long: 200 };
    await redraw();
    expect(width()).toBe(432);
    // With the person's own width nothing grows.
    fireEvent.keyDown(edge(), { key: 'ArrowLeft' });
    whole = { long: 500 };
    await redraw();
    expect(width()).toBe(424);
  });

  it('the edge ends at half of the page, its keys begin there, and the width that was kept stays', () => {
    page = 900;
    setListsWidth({ own: 600, fit: null });
    render(
      <div data-page="">
        <ListsColumn label="Fields">
          <i />
        </ListsColumn>
      </div>,
    );
    expect(edge()).toHaveAttribute('aria-valuemax', '450');
    expect(width()).toBe(450);
    expect(kept()).toEqual({ own: 600, fit: null });
    fireEvent.keyDown(edge(), { key: 'ArrowLeft' });
    expect(width()).toBe(442);
    fireEvent.keyDown(edge(), { key: 'End' });
    expect(kept()).toEqual({ own: 450, fit: null });
  });

  it('in the sheet of a narrow window there is no button', () => {
    isNarrow = true;
    render(
      <ListSection hue={1} isFirst title="First" search={search}>
        <i />
      </ListSection>,
    );
    expect(screen.queryByRole('button', { name: 'Show whole names' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Find' })).toBeInTheDocument();
  });

  it('a name in two parts needs what both lack, other texts nothing', () => {
    const { container } = render(
      <aside
        ref={(e) => {
          e?.style.setProperty('--lists-width', '300');
        }}
      >
        <span>
          <Name text="begin" data-begin="" />
          <Name text="end" data-end="" />
        </span>
        <Name text="one" />
        <span data-name="">wrapped</span>
        <b data-name="" ref={cutShort}>
          bold
        </b>
      </aside>,
    );
    const lists = container.querySelector('aside');
    if (lists === null) throw new Error('no lists');
    whole = { begin: 320, end: 315, one: 330, wrapped: 500 };
    expect(widthOfLists(lists)).toBe(337);
    // Whatever element has it: the names on traces are `b`.
    whole = { bold: 350 };
    expect(widthOfLists(lists)).toBe(352);
    whole = {};
    expect(widthOfLists(lists)).toBe(300);
  });
});

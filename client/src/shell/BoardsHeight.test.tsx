/** `unit:boards-height`: the boards' own height in the menu: kept, held to the window, given up, and where there is none. */
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderApp } from '../test/renderApp';
import { readTreeMemory, TREE_KEY, writeTreeMemory } from './boardsNavState';

/** What the menu has for its entries, and the tree's height without one of its own. */
let room = 700;
const USUAL = 200;
/** The Boards row, and what the entries below the tree keep. */
const OTHERS = 168;
const seen = new Set<() => void>();
const real = globalThis.ResizeObserver as typeof ResizeObserver | undefined;

const groups = (): HTMLElement => {
  const el = document.querySelector<HTMLElement>('[data-sidebar-groups]');
  if (el === null) throw new Error('no menu');
  return el;
};
/** As the style lays it out. */
const drawn = (): number =>
  groups().hasAttribute('data-own')
    ? Math.max(
        84,
        Math.min(Number(groups().style.getPropertyValue('--boards-height')), room - OTHERS),
      )
    : USUAL;

beforeEach(() => {
  room = 700;
  localStorage.clear();
  HTMLElement.prototype.setPointerCapture = vi.fn();
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
    if (this.hasAttribute('data-sidebar-groups')) return room;
    return this.hasAttribute('data-tree-area') ? drawn() : 0;
  });
  // Nothing else here has a place.
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return this.hasAttribute('data-tree-area')
      ? new DOMRect(0, 100 - groups().scrollTop, 200, drawn())
      : new DOMRect(0, 0, 0, 0);
  });
  globalThis.ResizeObserver = class {
    constructor(private readonly told: () => void) {}
    observe(): void {
      seen.add(this.told);
    }
    unobserve(): void {
      // Not used.
    }
    disconnect(): void {
      seen.delete(this.told);
    }
  } as unknown as typeof ResizeObserver;
});
afterEach(() => {
  vi.restoreAllMocks();
  seen.clear();
  delete (HTMLElement.prototype as Partial<HTMLElement>).setPointerCapture;
  if (real === undefined) delete (globalThis as Partial<typeof globalThis>).ResizeObserver;
  else globalThis.ResizeObserver = real;
});

async function open() {
  const app = renderApp('/t/demo/boards');
  const edge = await screen.findByRole('separator', { name: 'Height of the boards' });
  return { ...app, edge };
}
const own = (): string | null =>
  groups().hasAttribute('data-own') ? groups().style.getPropertyValue('--boards-height') : null;
const kept = (): number | null => readTreeMemory(localStorage).height;
/** From the edge, by so many px. */
function pull(edge: Element, by: number): void {
  const at = 100 + drawn() + 4;
  fireEvent.pointerDown(edge, { button: 0, clientY: at });
  fireEvent.pointerMove(edge, { clientY: at + by });
}

describe('unit:boards-height', () => {
  it('without one the menu is as it was; the edge says the height and its bounds', async () => {
    const { edge } = await open();
    expect(own()).toBeNull();
    expect(edge).toHaveAttribute('aria-orientation', 'horizontal');
    expect(edge).toHaveAttribute('aria-valuenow', '200');
    expect(edge).toHaveAttribute('aria-valuemin', '84');
    expect(edge).toHaveAttribute('aria-valuemax', '532');
  });

  it('a drag is kept as it ends, not before, and held to the bounds', async () => {
    const { edge } = await open();
    pull(edge, 60);
    expect([own(), kept()]).toEqual(['260', null]);
    fireEvent.pointerUp(edge, { clientY: 364 });
    expect([own(), kept()]).toEqual(['260', 260]);
    pull(edge, 2000);
    fireEvent.pointerUp(edge, { clientY: 2364 });
    expect(kept()).toBe(532);
    pull(edge, -2000);
    fireEvent.pointerUp(edge, { clientY: -1000 });
    expect(kept()).toBe(84);
    fireEvent.doubleClick(edge);
    expect([own(), kept()]).toEqual([null, null]);
  });

  it('a drag that is given up, or whose edge goes, leaves what was', async () => {
    const { edge, user } = await open();
    pull(edge, 60);
    fireEvent.pointerCancel(edge);
    expect([own(), kept()]).toEqual([null, null]);
    fireEvent.keyDown(edge, { key: 'ArrowDown' });
    expect([own(), kept()]).toEqual(['208', 208]);
    pull(edge, 60);
    expect(own()).toBe('268');
    await user.click(screen.getByRole('button', { name: 'List of boards' }));
    expect(screen.queryByRole('separator', { name: 'Height of the boards' })).toBeNull();
    expect([own(), kept()]).toEqual(['208', 208]);
  });

  it('a lower window shows less of it and forgets nothing', async () => {
    writeTreeMemory(localStorage, { height: 500 });
    const { edge } = await open();
    expect(edge).toHaveAttribute('aria-valuenow', '500');
    room = 400;
    act(() => {
      for (const told of seen) told();
    });
    expect(edge).toHaveAttribute('aria-valuemax', '232');
    expect(edge).toHaveAttribute('aria-valuenow', '232');
    expect(kept()).toBe(500);
    room = 700;
    act(() => {
      for (const told of seen) told();
    });
    expect(edge).toHaveAttribute('aria-valuenow', '500');
  });

  it('a drag that begins while the whole menu is scrolled keeps the line under the pointer', async () => {
    const { edge } = await open();
    groups().scrollTop = 40;
    // The line is at 260. With a height of the boards' own the menu is at its top again: they begin at 100.
    fireEvent.pointerDown(edge, { button: 0, clientY: 264 });
    fireEvent.pointerMove(edge, { clientY: 274 });
    expect(own()).toBe('170');
    groups().scrollTop = 0;
    fireEvent.pointerMove(edge, { clientY: 294 });
    fireEvent.pointerUp(edge, { clientY: 294 });
    expect(kept()).toBe(190);
  });

  it('where nothing can move there is no line, and a drag ends with it', async () => {
    const { edge } = await open();
    const line = () => screen.queryByRole('separator', { name: 'Height of the boards' });
    const resize = (to: number): void => {
      room = to;
      act(() => {
        for (const told of seen) told();
      });
    };
    pull(edge, 60);
    expect(own()).toBe('260');
    resize(252);
    expect(line()).toBeNull();
    expect([own(), kept()]).toEqual([null, null]);
    resize(253);
    expect(line()).toBeInTheDocument();
  });

  it('the collapsed menu has neither, and it is back with the menu', async () => {
    writeTreeMemory(localStorage, { height: 300 });
    const { user } = await open();
    expect(own()).toBe('300');
    await user.click(screen.getByRole('button', { name: 'Collapse sidebar' }));
    await waitFor(() => {
      expect(own()).toBeNull();
    });
    expect(screen.queryByRole('separator', { name: 'Height of the boards' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Expand sidebar' }));
    await screen.findByRole('separator', { name: 'Height of the boards' });
    expect(own()).toBe('300');
  });

  it('works for this page where nothing can be kept', async () => {
    const { edge } = await open();
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    fireEvent.keyDown(edge, { key: 'ArrowDown', shiftKey: true });
    expect(own()).toBe('232');
    set.mockRestore();
    expect(localStorage.getItem(TREE_KEY)).not.toContain('"height":232');
  });
});

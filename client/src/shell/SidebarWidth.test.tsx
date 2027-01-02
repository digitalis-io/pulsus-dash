/** `unit:sidebar-width`: the sidebar's own width, whole names, the edge and its keys. */
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderApp } from '../test/renderApp';
import {
  clampWidth,
  readSidebarWidth,
  switched,
  WIDTH_DEFAULT,
  WIDTH_KEY,
  WIDTH_MAX,
  WIDTH_MIN,
  writeSidebarWidth,
} from './sidebarWidth';

/** The text boxes end here; the sidebar starts at 0. */
let textRight = 300;

const rect = (right: number): DOMRect => new DOMRect(0, 0, right, 28);

beforeEach(() => {
  textRight = 300;
  Range.prototype.getBoundingClientRect = () => rect(textRight);
  HTMLElement.prototype.setPointerCapture = vi.fn();
  localStorage.clear();
});
afterEach(() => {
  delete (Range.prototype as Partial<Range>).getBoundingClientRect;
  delete (HTMLElement.prototype as Partial<HTMLElement>).setPointerCapture;
});

async function open() {
  renderApp('/t/demo/boards');
  const edge = await screen.findByRole('separator', { name: 'Sidebar width' });
  const button = screen.getByRole('button', { name: 'Show whole names' });
  await screen.findAllByRole('link', { name: 'Service overview' });
  const width = (): string =>
    edge.closest<HTMLElement>('[data-sidebar]')?.style.getPropertyValue('--sidebar-width') ?? '';
  return { edge, button, width };
}

describe('unit:sidebar-width state', () => {
  it('reads what it wrote, within the bounds, and nothing else', () => {
    writeSidebarWidth(localStorage, { own: 300, fit: 420 });
    expect(readSidebarWidth(localStorage)).toEqual({ own: 300, fit: 420 });
    localStorage.setItem(WIDTH_KEY, '{"own":9999,"fit":"wide"}');
    expect(readSidebarWidth(localStorage)).toEqual({ own: WIDTH_MAX, fit: null });
    for (const broken of ['', '{', 'null', '7', '{"own":null}']) {
      localStorage.setItem(WIDTH_KEY, broken);
      expect(readSidebarWidth(localStorage)).toEqual({ own: WIDTH_DEFAULT, fit: null });
    }
    expect(readSidebarWidth(null)).toEqual({ own: WIDTH_DEFAULT, fit: null });
    expect(clampWidth(3)).toBe(WIDTH_MIN);
  });

  it('switches between the two widths, and always does something', () => {
    expect(switched({ own: 250, fit: null }, 400)).toEqual({ own: 250, fit: 400 });
    expect(switched({ own: 250, fit: 400 }, 400)).toEqual({ own: 250, fit: null });
    const same = switched({ own: 400, fit: null }, 400);
    expect(switched(same, 400)).toEqual({ own: WIDTH_DEFAULT, fit: null });
  });
});

describe('unit:sidebar-width sidebar', () => {
  it('shows whole names and goes back, and remembers it', async () => {
    const { button, width } = await open();
    expect(width()).toBe('212');
    expect(button).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(button);
    expect(width()).toBe('336');
    expect(button).toHaveAttribute('aria-pressed', 'true');
    expect(readSidebarWidth(localStorage)).toEqual({ own: 212, fit: 336 });
    fireEvent.click(button);
    expect(width()).toBe('212');
  });

  it('widens for longer names while names are whole, and never narrows by itself', async () => {
    const { edge, width } = await open();
    fireEvent.doubleClick(edge);
    expect(width()).toBe('336');
    const list = edge.closest('aside')?.querySelector('[data-sidebar-groups]');
    const grow = async (right: number): Promise<void> => {
      textRight = right;
      await act(async () => {
        list?.append(document.createElement('i'));
        await new Promise((r) => setTimeout(r, 60));
      });
    };
    await grow(400);
    expect(width()).toBe('436');
    await grow(250);
    expect(width()).toBe('436');
  });

  it('the edge can be dragged; the width stays after the pointer goes', async () => {
    const { edge, width } = await open();
    fireEvent.pointerDown(edge, { button: 0, clientX: 0 });
    fireEvent.pointerMove(edge, { clientX: 320 });
    expect(width()).toBe('320');
    expect(edge.closest('[data-sidebar]')).toHaveAttribute('data-resizing');
    fireEvent.pointerUp(edge, { clientX: 320 });
    expect(edge.closest('[data-sidebar]')).not.toHaveAttribute('data-resizing');
    fireEvent.pointerMove(edge, { clientX: 500 });
    expect(width()).toBe('320');
    expect(readSidebarWidth(localStorage).own).toBe(320);
  });

  it('at its least width a drag to the left does nothing', async () => {
    writeSidebarWidth(localStorage, { own: WIDTH_MIN, fit: null });
    const { edge, width } = await open();
    fireEvent.pointerDown(edge, { button: 0, clientX: 0 });
    fireEvent.pointerMove(edge, { clientX: 60 });
    fireEvent.pointerUp(edge, { clientX: 60 });
    expect(width()).toBe(String(WIDTH_MIN));
    expect(screen.getByRole('separator', { name: 'Sidebar width' })).toBeInTheDocument();
  });

  it('a drag that is taken away goes back to the width before it, also where nothing is kept', async () => {
    const { edge, width } = await open();
    fireEvent.keyDown(edge, { key: 'ArrowRight' });
    expect(width()).toBe('220');
    localStorage.clear();
    fireEvent.pointerDown(edge, { button: 0, clientX: 0 });
    fireEvent.pointerMove(edge, { clientX: 400 });
    expect(width()).toBe('400');
    fireEvent.pointerCancel(edge);
    expect(width()).toBe('220');
  });

  it('dragged to almost nothing it collapses, and expands to the width from before', async () => {
    writeSidebarWidth(localStorage, { own: 300, fit: null });
    const { edge } = await open();
    fireEvent.pointerDown(edge, { button: 0, clientX: 0 });
    fireEvent.pointerMove(edge, { clientX: 60 });
    fireEvent.pointerUp(edge, { clientX: 60 });
    expect(screen.queryByRole('separator', { name: 'Sidebar width' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));
    expect(screen.getByRole('separator', { name: 'Sidebar width' })).toHaveAttribute(
      'aria-valuenow',
      '300',
    );
  });

  it('the edge has keys: arrows, Shift, Home, End and Enter', async () => {
    const { edge, width } = await open();
    const press = (key: string, shiftKey = false): string => {
      fireEvent.keyDown(edge, { key, shiftKey });
      return width();
    };
    expect(press('ArrowRight')).toBe('220');
    expect(press('ArrowRight', true)).toBe('252');
    expect(press('ArrowLeft')).toBe('244');
    expect(press('Home')).toBe(String(WIDTH_MIN));
    expect(press('End')).toBe(String(WIDTH_MAX));
    expect(press('Enter')).toBe('336');
    expect(press('Enter')).toBe(String(WIDTH_MAX));
  });
});

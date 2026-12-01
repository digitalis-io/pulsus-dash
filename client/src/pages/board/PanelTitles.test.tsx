/**
 * `unit:panel-title-fit`: a narrow panel header gives its title the space first. The stat's state
 * tag shrinks to its glyph before the title is cut; a title is cut only when it does not fit even
 * then, and only then carries its full text as a tooltip; a wider header brings the tag's word back.
 *
 * jsdom has no layout, so a small model lays the header out: 8 px a character, the unit 30 px, the
 * tag 44 px with its word or 16 px as a glyph, 8 px gaps, the title shrinking to what is left.
 */
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installResizeObserver, resizeAll } from '../../test/fakeResizeObserver';
import { PanelTitles } from './PanelTitles';

let header = 0;
const saved = new Map<string, PropertyDescriptor | undefined>();
const GAP = 8;

function widthOf(el: Element): number {
  if (el.hasAttribute('data-stat-chip')) return el.hasAttribute('data-compact') ? 16 : 44;
  if (el.hasAttribute('data-panel-unit')) return 30;
  if (el.hasAttribute('data-panel-title')) return titleBox(el).client;
  return 0;
}

function titleBox(el: Element): { scroll: number; client: number } {
  const scroll = el.textContent.length * 8;
  const row = el.parentElement;
  const others = (row === null ? [] : [...row.children]).filter((c) => c !== el);
  const used = others.reduce((s, c) => s + widthOf(c), 0) + GAP * others.length;
  return { scroll, client: Math.max(0, Math.min(scroll, header - used)) };
}

function install(): void {
  const def = (
    name: 'scrollWidth' | 'clientWidth' | 'offsetWidth',
    get: (el: HTMLElement) => number,
  ) => {
    saved.set(name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name));
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get(this: HTMLElement) {
        return get(this);
      },
    });
  };
  def('scrollWidth', (el) =>
    el.hasAttribute('data-panel-title') ? titleBox(el).scroll : widthOf(el),
  );
  def('clientWidth', (el) => (el.hasAttribute('data-panel-titles') ? header : widthOf(el)));
  def('offsetWidth', (el) => widthOf(el));
}

beforeEach(() => {
  installResizeObserver();
  install();
});
afterEach(() => {
  for (const [n, d] of saved) {
    if (d === undefined) Reflect.deleteProperty(HTMLElement.prototype, n);
    else Object.defineProperty(HTMLElement.prototype, n, d);
  }
  saved.clear();
});

function at(width: number): void {
  header = width;
  act(() => {
    resizeAll(width, 36);
  });
}

function mount(title: string, issues: string | null = null) {
  return render(
    <PanelTitles heading="h3" title={title} untitled={false} unit="%" state="ok" issues={issues} />,
  );
}

const chip = (): HTMLElement => {
  const el = document.querySelector<HTMLElement>('[data-stat-chip]');
  if (el === null) throw new Error('no chip');
  return el;
};

describe('unit:panel-title-fit', () => {
  it('a wide header shows the title and the whole tag', () => {
    mount('Memory used');
    at(300);
    expect(chip()).not.toHaveAttribute('data-compact');
    expect(screen.getByRole('heading', { name: 'Memory used' })).not.toHaveAttribute('title');
  });

  it('a narrow header shrinks the tag to its glyph and keeps the title whole', () => {
    mount('Memory used');
    at(160);
    expect(chip()).toHaveAttribute('data-compact');
    // The state stays readable: the glyph shows, the word is for assistive technology only.
    expect(chip()).toHaveTextContent('●');
    const h = screen.getByRole('heading', { name: 'Memory used' });
    expect(h.scrollWidth).toBe(h.clientWidth);
    expect(h).not.toHaveAttribute('title');
  });

  it('a title that cannot fit even then is cut, with its full text as a tooltip', () => {
    mount('Root disk used');
    at(120);
    expect(chip()).toHaveAttribute('data-compact');
    const h = screen.getByRole('heading', { name: 'Root disk used' });
    expect(h.scrollWidth).toBeGreaterThan(h.clientWidth);
    expect(h).toHaveAttribute('title', 'Root disk used');
  });

  it('the problem counts go with the word, and come back when the header widens', () => {
    mount('CPU busy', '■ 1 failing');
    at(100);
    expect(chip()).toHaveAttribute('data-compact');
    expect(document.querySelector('[data-stat-issues]')).toBeNull();
    at(400);
    expect(chip()).not.toHaveAttribute('data-compact');
    expect(document.querySelector('[data-stat-issues]')).toHaveTextContent('■ 1 failing');
  });
});

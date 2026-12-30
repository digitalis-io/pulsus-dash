// unit:prom-lists: the height of the cards (T09 §4.9), whatever window it was dragged in.
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Trays } from './Trays';

const KEY = 'test.trays';
const size = (width: number, height: number) => {
  Object.assign(window, { innerWidth: width, innerHeight: height });
  window.dispatchEvent(new Event('resize'));
};
const show = () => {
  const r = render(
    <Trays
      storageKey={KEY}
      tabsLabel="tabs"
      tab="a"
      onTab={() => undefined}
      control={() => undefined}
      heightLabel="height"
      widthLabel={(l, r) => `${l} ${r}`}
      trays={[{ id: 'a', title: 'A', card: <p>a</p> }]}
    />,
  );
  const root = r.container.querySelector<HTMLElement>('[data-trays]');
  if (root === null) throw new Error('no cards');
  return () => root.style.getPropertyValue('--tray-px');
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  size(1024, 768);
});

describe('unit:prom-lists the height of the cards', () => {
  it('leaves room for the query and the result, also when the window gets lower', () => {
    localStorage.setItem(KEY, JSON.stringify({ widths: null, height: 1_000 }));
    size(1440, 900);
    const height = show();
    expect(height()).toBe('570');
    act(() => {
      size(1440, 700);
    });
    expect(height()).toBe('370');
    act(() => {
      size(1440, 1_600);
    });
    // What was dragged comes back.
    expect(height()).toBe('1000');
  });

  it('is the phone’s own there', () => {
    localStorage.setItem(KEY, JSON.stringify({ widths: null, height: 500 }));
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    expect(show()()).toBe('');
  });
});

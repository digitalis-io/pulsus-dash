/**
 * #649: once the grid chunk has loaded, a board opens without the grid's Suspense fallback: the
 * panels mount in the board's first render with data, not one retry later.
 */
import { screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { EngineWrapper } from '../../test/boardTestKit';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { renderApp } from '../../test/renderApp';
import { preloadBoardGrid } from './BoardPage';

beforeEach(() => {
  installResizeObserver();
});

describe('board grid chunk (#649)', () => {
  it('a loaded grid chunk never shows the grid fallback', async () => {
    await preloadBoardGrid();
    const fallbacks: Element[] = [];
    const mo = new MutationObserver((ms) => {
      for (const m of ms)
        for (const n of m.addedNodes) {
          if (!(n instanceof Element)) continue;
          const all = [n, ...n.querySelectorAll('*')];
          for (const e of all)
            if (e.matches('[data-board-grid][aria-busy="true"]')) fallbacks.push(e);
        }
    });
    mo.observe(document.body, { childList: true, subtree: true });
    renderApp('/t/demo/board/b-1', { wrapper: EngineWrapper, rangeStore: 'off' });
    expect(await screen.findAllByRole('heading', { level: 3, hidden: true })).not.toHaveLength(0);
    mo.disconnect();
    expect(fallbacks).toEqual([]);
  });
});

/**
 * #652: a panel outside the viewport renders as a cheap placeholder (its title on the card, in its
 * grid cell) until it nears the viewport; the panels in view render with the grid's first render,
 * the ones near it on the observer's first report, and a rendered panel stays rendered.
 */
import { render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PanelSpec } from '../../api/types';
import { GAP, ROW } from '../../boards/layout';
import {
  installIntersectionObserver,
  marginsOf,
  setVisible,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { BoardGrid } from './BoardGrid';

function panel(id: string, y: number, h = 8): PanelSpec {
  return {
    id,
    title: `Panel ${id}`,
    grid: { x: 0, y, w: 6, h },
    query: { lang: 'promql', text: 'up' },
    vis: { kind: 'line' },
  };
}

/** Grid top 100 px, viewport 800 px: A (100–532) and B (548–980) meet it; C (996–) and D do not. */
const PANELS = [panel('A', 0), panel('B', 8), panel('C', 16), panel('D', 40)];
const VIEW_H = 800;

let mounted: string[] = [];
function Probe({ id }: { id: string }) {
  useEffect(() => {
    mounted.push(id);
  }, [id]);
  return <section data-panel={id}>{id}</section>;
}

/** The grid's box: `width` wide, its top at 100 px; every other element has none (jsdom). */
function installGridBox(width: number): () => void {
  const rect = Object.getOwnPropertyDescriptor(Element.prototype, 'getBoundingClientRect');
  Element.prototype.getBoundingClientRect = function (this: Element) {
    if (this.hasAttribute('data-board-grid')) {
      return DOMRect.fromRect({ x: 0, y: 100, width, height: 4000 });
    }
    return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
  };
  return () => {
    if (rect !== undefined) Object.defineProperty(Element.prototype, 'getBoundingClientRect', rect);
  };
}

function grid() {
  return (
    <BoardGrid
      mode="view"
      panels={PANELS}
      readOnly={false}
      onLayout={() => undefined}
      onBlocked={() => undefined}
      renderPanel={(p) => <Probe id={p.id} />}
    />
  );
}

const placeholder = (id: string) =>
  document.querySelector<HTMLElement>(`[data-panel-placeholder="${id}"]`);
const rendered = (id: string) =>
  document.querySelector(`[data-panel="${id}"]:not([data-panel-placeholder])`) !== null;

let restore: () => void = () => undefined;
beforeEach(() => {
  mounted = [];
  installResizeObserver();
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(VIEW_H);
});
afterEach(() => {
  restore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('BoardGrid off-screen panels (#652)', () => {
  it('renders the panels in view at once and the rest as placeholders in their cells', () => {
    installIntersectionObserver();
    restore = installGridBox(1200);
    render(grid());
    expect(mounted.sort()).toEqual(['A', 'B']);
    expect(rendered('C')).toBe(false);
    expect(rendered('D')).toBe(false);
    for (const id of ['C', 'D']) {
      const ph = placeholder(id);
      expect(ph).not.toBeNull();
      // The title stays: a heading on the card, as a rendered panel shows it.
      expect(screen.getByRole('heading', { level: 3, name: `Panel ${id}` })).toBeTruthy();
      // Its grid cell keeps the panel's size: no shift when the panel replaces it.
      const item = ph?.closest<HTMLElement>('.react-grid-item');
      expect(item?.style.height).toBe(`${String(8 * ROW + 7 * GAP)}px`);
    }
    expect(placeholder('A')).toBeNull();
  });

  it("a placeholder is the panel's card to the page: its id and cell, so a lookup scrolls to it", () => {
    installIntersectionObserver();
    restore = installGridBox(1200);
    render(grid());
    const ph = placeholder('C');
    expect(ph?.dataset['panel']).toBe('C');
    expect(ph?.dataset['grid']).toBe('0,16,6,8');
  });

  it('a placeholder renders its panel as it nears the viewport, and the panel stays', () => {
    installIntersectionObserver();
    restore = installGridBox(1200);
    render(grid());
    const found = placeholder('C');
    expect(found).toBeInstanceOf(HTMLElement);
    const c = found as HTMLElement;
    // Watched with a margin: the panel mounts before it scrolls into view.
    const margins = marginsOf(c);
    expect(margins).toHaveLength(1);
    expect(margins[0]).not.toBe('0px');
    setVisible(c, true);
    expect(rendered('C')).toBe(true);
    expect(placeholder('C')).toBeNull();
    expect(rendered('D')).toBe(false);
    expect(mounted.sort()).toEqual(['A', 'B', 'C']);
    // Leaving the margin again keeps it.
    setVisible(c, false);
    expect(rendered('C')).toBe(true);
  });

  it('the grid holds its height from its first render, so a grid below it places its panels', () => {
    installIntersectionObserver();
    restore = installGridBox(1200);
    render(grid());
    const box = document.querySelector<HTMLElement>('[data-board-grid]');
    // D ends at row 48: 48 rows and 47 gaps.
    expect(box?.style.minHeight).toBe(`${String(48 * ROW + 47 * GAP)}px`);
  });

  it('a panel added later renders at once, and the change renders the grid once', () => {
    installIntersectionObserver();
    restore = installGridBox(1200);
    let calls = 0;
    const props = (panels: readonly PanelSpec[]) => ({
      mode: 'view' as const,
      panels,
      readOnly: false,
      onLayout: () => undefined,
      onBlocked: () => undefined,
      renderPanel: (p: PanelSpec) => {
        calls += 1;
        return <Probe id={p.id} />;
      },
    });
    const view = render(<BoardGrid {...props(PANELS)} />);
    calls = 0;
    const added = [...PANELS, panel('E', 60)];
    view.rerender(<BoardGrid {...props(added)} />);
    expect(rendered('E')).toBe(true);
    expect(calls).toBe(added.length);
  });

  it('every panel renders when the grid has no box to place them against', () => {
    installIntersectionObserver();
    restore = installGridBox(0);
    render(grid());
    expect(mounted.sort()).toEqual(['A', 'B', 'C', 'D']);
  });

  it('every panel renders without an IntersectionObserver', () => {
    uninstallIntersectionObserver();
    restore = installGridBox(1200);
    render(grid());
    expect(mounted.sort()).toEqual(['A', 'B', 'C', 'D']);
  });
});

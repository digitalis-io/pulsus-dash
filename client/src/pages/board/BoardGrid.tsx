/**
 * The board grid (plan #61 Part B §4.3, #111), one component for View and Edit mode, loaded lazily
 * with the board: `react-grid-layout` with 12 columns, 40 px rows, 16 px gaps and no padding. The
 * mode changes props only, so every panel stays mounted when the board enters or leaves Edit mode:
 * drag and resize are enabled, and the resize handle shown, in Edit mode only. View mode orders
 * the panels `(y, x)` in the DOM; Edit mode keeps the draft's order, so a keyboard move does not
 * move the focused panel in the DOM. No compaction and no pushing: a drop onto another panel is
 * refused and gaps stay, as with the keyboard. A drop is reported only when the moved panel fits
 * the server's limits and overlaps nothing; otherwise the grid is reset to the draft and
 * `onBlocked` announces it.
 *
 * On a phone (`usePhone`, #883) both modes show one panel a row in reading order (`phoneLayout`).
 * That is only a way of showing: nothing can be dragged or resized there, and `panels`, which each
 * panel is rendered from, stay as they are stored.
 *
 * Off-screen panels (#652): a panel outside the viewport renders as a placeholder (its card and
 * title, in its own grid cell, so nothing shifts) until it comes within a viewport's height of the
 * viewport (`NEAR_MARGIN`); then it renders, and stays rendered. The panels in view render with the
 * grid's first render, placed from the grid's box and their rows, so they plan and send their
 * queries before the rest of the board renders; the ones near the viewport follow on the near
 * observer's first report. Without an IntersectionObserver, or when the grid has no box to place
 * them against, every panel renders. A panel added after the first render renders at once.
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  GridLayout,
  noCompactor,
  type Compactor,
  type EventCallback,
  type Layout,
} from 'react-grid-layout';
import 'react-grid-layout/css/styles.css';
import { usePanelTitle } from '../../boards/useShownTitle';
import type { PanelSpec } from '../../api/types';
import type { LayoutItem } from '../../boards/editorState';
import {
  COLS,
  GAP,
  GRID_LIMITS,
  gridHeightCss,
  phoneLayout,
  placeable,
  readingOrder,
  ROW,
  rowsPx,
} from '../../boards/layout';
import { createVisibilityTracker, type VisibilityTracker } from '../../boards/visibility';
import { contentWidth } from '../../explore/useElementWidth';
import { cx } from '../../kit/cx';
import { usePhone } from '../../state/usePhone';
import styles from './Board.module.css';

/**
 * The grid's content width (#649): measured in a layout effect before the grid mounts, so the
 * panels mount at their own widths in the same synchronous re-render, not at a default width a
 * frame earlier (none plans a query for a width it is about to lose); a `ResizeObserver` follows.
 * Measured again as the window becomes a phone's or stops being one: the observer's report comes a
 * frame after the new layout, which would be painted at the old width.
 */
function useGridWidth(phone: boolean) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const node = containerRef.current;
    if (node === null) return undefined;
    setWidth(contentWidth(node));
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver((entries) => {
      const w = Math.round(entries[0]?.contentRect.width ?? 0);
      setWidth((prev) => (prev === w ? prev : w));
    });
    ro.observe(node);
    return () => {
      ro.disconnect();
    };
  }, [phone]);
  return { width: width ?? 0, containerRef, mounted: width !== null };
}

/**
 * The margin around the viewport within which a placeholder renders its panel (#652): one viewport
 * height above and below. The observer resolves the top and bottom percentages against the root's
 * height, not its width (#656, `e2e:board-near-lead` on non-square viewports).
 */
export const NEAR_MARGIN = '100% 0px';

/**
 * The panels the grid's first render shows (#652): `known` every panel at the first measure,
 * `inView` those whose cells meet the viewport then; `all` when there is nothing to place them
 * against (no IntersectionObserver, or the grid has no box).
 */
type FirstView =
  'all' | { readonly known: ReadonlySet<string>; readonly inView: ReadonlySet<string> };

/** Which `panels` meet the viewport, from the grid's box and their rows (a layout read). */
export function firstView(node: HTMLElement, panels: readonly PanelSpec[]): FirstView {
  if (typeof (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver !== 'function')
    return 'all';
  const box = node.getBoundingClientRect();
  if (box.width <= 0) return 'all';
  const vh = window.innerHeight || document.documentElement.clientHeight;
  const inView = new Set<string>();
  for (const p of panels) {
    const top = box.top + p.grid.y * (ROW + GAP);
    const bottom = top + rowsPx(p.grid.h);
    if (top < vh && bottom > 0) inView.add(p.id);
  }
  return { known: new Set(panels.map((p) => p.id)), inView };
}

function PanelPlaceholder({
  panel,
  attach,
}: {
  panel: PanelSpec;
  attach: (el: HTMLElement | null) => void;
}) {
  const id = useId();
  const title = usePanelTitle(panel);
  return (
    <section
      ref={attach}
      className={cx(styles['panel'])}
      aria-labelledby={id}
      // The panel's card to the page (its id and cell, as a rendered panel's), so a lookup by
      // `data-panel` finds it and can scroll it into view; `data-panel-placeholder` marks it.
      data-panel={panel.id}
      data-panel-placeholder={panel.id}
      data-grid={[panel.grid.x, panel.grid.y, panel.grid.w, panel.grid.h].join(',')}
    >
      <div className={cx(styles['panelHeader'])}>
        <div className={cx(styles['titles'])}>
          <h3
            id={id}
            className={cx(styles['title'], panel.title === '' ? styles['untitled'] : undefined)}
          >
            {title}
          </h3>
        </div>
      </div>
    </section>
  );
}

/** A panel, or its placeholder until it nears the viewport (#652). */
function PanelSlot({
  panel,
  initial,
  near,
  onShown,
  children,
}: {
  panel: PanelSpec;
  initial: boolean;
  near: VisibilityTracker;
  onShown: (id: string) => void;
  children: ReactNode;
}) {
  const [shown, setShown] = useState(initial);
  const [el, setEl] = useState<HTMLElement | null>(null);
  const id = panel.id;
  useEffect(() => {
    if (shown || el === null) return undefined;
    return near.observe(el, (v) => {
      if (!v) return;
      onShown(id);
      setShown(true);
    });
  }, [shown, el, near, id, onShown]);
  return shown ? children : <PanelPlaceholder panel={panel} attach={setEl} />;
}

export interface BoardGridProps {
  mode: 'view' | 'edit';
  panels: readonly PanelSpec[];
  /** A save is in flight: no drag and no resize (Edit mode). */
  readOnly: boolean;
  /** The panels the pointer moved or resized (only those). */
  onLayout: (items: LayoutItem[]) => void;
  /** A drop that does not fit or overlaps; `panel` is unchanged. */
  onBlocked: (panel: PanelSpec) => void;
  renderPanel: (panel: PanelSpec) => ReactNode;
}

const COMPACTOR: Compactor = { ...noCompactor, preventCollision: true };
const GRID_CONFIG = {
  cols: COLS,
  rowHeight: ROW,
  margin: [GAP, GAP] as const,
  containerPadding: [0, 0] as const,
  maxRows: GRID_LIMITS.maxBottom,
};
const RESIZE_HANDLES = ['se'] as const;
const NO_HANDLES = [] as const;

/**
 * react-draggable adds a `<style id="react-draggable-style-el">` filled through `innerHTML` when a
 * drag starts, which Trusted Types blocks (T18-004), so the drag would never start. It skips that
 * when an element with the id exists. An empty `<style>` would still be an inline style under the
 * CSP (`style-src 'self'`), so the marker is an inert `<meta>`; `Board.module.css` holds the same
 * selection rules.
 */
const DRAGGABLE_STYLE_ID = 'react-draggable-style-el';

function useDraggableStyleElement(edit: boolean): void {
  useEffect(() => {
    if (!edit || document.getElementById(DRAGGABLE_STYLE_ID) !== null) return;
    const el = document.createElement('meta');
    el.id = DRAGGABLE_STYLE_ID;
    document.head.append(el);
  }, [edit]);
}

export function BoardGrid({
  mode,
  panels,
  readOnly,
  onLayout,
  onBlocked,
  renderPanel,
}: BoardGridProps) {
  const edit = mode === 'edit';
  const phone = usePhone();
  const live = edit && !readOnly && !phone;
  const placed = useMemo(() => (phone ? phoneLayout(panels) : panels), [phone, panels]);
  useDraggableStyleElement(edit);
  const { width, containerRef, mounted: measured } = useGridWidth(phone);
  // #652: what the first render shows, read in the same layout pass as the width; the panels a
  // placeholder has rendered since (kept across a refused drop's fresh grid); the near observer.
  const [first, setFirst] = useState<FirstView | null>(null);
  // The grid's height from its first render (#652): every grid of the board measures its place in
  // the same layout pass, before any of them has mounted its panels, so each holds its own rows
  // (set through the CSSOM, as the CSP allows; react-grid-layout's own height matches it).
  const height = useMemo(() => gridHeightCss(placed), [placed]);
  useLayoutEffect(() => {
    const node = containerRef.current;
    if (node !== null) node.style.minHeight = height;
  }, [containerRef, height]);
  useLayoutEffect(() => {
    const node = containerRef.current;
    // Read once: later panel changes keep the first answer.
    setFirst((prev) => prev ?? (node === null ? 'all' : firstView(node, placed)));
  }, [containerRef, placed]);
  const [shownIds] = useState(() => new Set<string>());
  const onShown = useCallback(
    (id: string) => {
      shownIds.add(id);
    },
    [shownIds],
  );
  // Each placeholder stops its own observation as it renders its panel or unmounts.
  const [near] = useState(() => createVisibilityTracker({ rootMargin: NEAR_MARGIN, seed: false }));
  const mounted = measured && first !== null;
  const initiallyShown = (id: string): boolean =>
    first === null ||
    first === 'all' ||
    !first.known.has(id) ||
    first.inView.has(id) ||
    shownIds.has(id);
  // Bumped when a drop is refused: a fresh grid shows the draft again.
  const [revision, setRevision] = useState(0);
  const layout: Layout = useMemo(
    () => placed.map((p) => ({ i: p.id, x: p.grid.x, y: p.grid.y, w: p.grid.w, h: p.grid.h })),
    [placed],
  );
  const ordered = useMemo(
    () => (edit && !phone ? panels : readingOrder(panels)),
    [edit, phone, panels],
  );

  const stop: EventCallback = (next, oldItem) => {
    if (oldItem === null) return;
    const panel = panels.find((p) => p.id === oldItem.i);
    const item = next.find((l) => l.i === oldItem.i);
    if (panel === undefined || item === undefined) return;
    const g = { x: item.x, y: item.y, w: item.w, h: item.h };
    const p = panel.grid;
    if (g.x === p.x && g.y === p.y && g.w === p.w && g.h === p.h) return;
    if (!placeable(g, panels, panel.id)) {
      setRevision((r) => r + 1);
      onBlocked(panel);
      return;
    }
    onLayout([{ i: panel.id, ...g }]);
  };

  return (
    <div ref={containerRef} className={cx(styles['grid'])} data-board-grid="">
      {mounted && (
        <GridLayout
          key={revision}
          width={width}
          gridConfig={GRID_CONFIG}
          dragConfig={{
            enabled: live,
            handle: '[data-drag-handle]',
            cancel: 'button, a, input, textarea, [role="menuitem"]',
            threshold: 3,
          }}
          resizeConfig={{ enabled: live, handles: edit && !phone ? RESIZE_HANDLES : NO_HANDLES }}
          compactor={COMPACTOR}
          layout={layout}
          onDragStop={stop}
          onResizeStop={stop}
        >
          {ordered.map((p) => (
            <div key={p.id} className={cx(styles['item'])}>
              <PanelSlot panel={p} initial={initiallyShown(p.id)} near={near} onShown={onShown}>
                {renderPanel(p)}
              </PanelSlot>
            </div>
          ))}
        </GridLayout>
      )}
    </div>
  );
}

export default BoardGrid;

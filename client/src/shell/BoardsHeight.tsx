/**
 * The height of the boards in the menu (IA-021): the line under them can be dragged as the menu's own edge. With a height of
 * the person's own the boards keep it, and what is below them scrolls in the rest; a double click or Enter goes back to the
 * usual height. It is kept as chosen, and a window too low for it shows less of it (`Sidebar.module.css`, `data-own`).
 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { t } from '../i18n/start';
import { WidthEdge } from '../kit/WidthEdge';
import { size } from '../styles/measures';
import { safeStorage } from '../theme/theme';
import { readTreeMemory, writeTreeMemory } from './boardsNavState';

/** Three rows, as in the style. */
const LEAST = size.control * 3;
/** The Boards row above the tree, and what the entries below it keep (`--rest-least`). */
const OTHERS = size.control * 6;

const groupsOf = (el: Element | null): HTMLElement | null =>
  el?.closest<HTMLElement>('[data-sidebar-groups]') ?? null;
const treeOf = (edge: Element | null): Element | null =>
  edge?.closest('[data-boards]')?.querySelector('[data-tree-area]') ?? null;

/** The person's own height, or null, and its setter; `isOff` where the menu has no such edge. */
export function useBoardsHeight(boards: RefObject<Element | null>, isOff: boolean) {
  const [own, setOwn] = useState(() => readTreeMemory(safeStorage()).height);
  useLayoutEffect(() => {
    const groups = groupsOf(boards.current);
    if (isOff || own === null || groups === null) return undefined;
    groups.setAttribute('data-own', '');
    groups.style.setProperty('--boards-height', String(own));
    return () => {
      groups.removeAttribute('data-own');
    };
  }, [boards, isOff, own]);
  return [own, setOwn] as const;
}

export function BoardsHeight({
  own,
  onOwn,
}: {
  readonly own: number | null;
  readonly onOwn: (px: number | null) => void;
}) {
  const place = useRef<HTMLSpanElement>(null);
  /** The tree's height now, and the most it can have in this window. */
  const [now, setNow] = useState({ px: LEAST, most: LEAST });
  /** The height while the edge is dragged, and the one before. */
  const drag = useRef<{ readonly to: number; readonly from: number | null } | null>(null);

  useLayoutEffect(() => {
    const groups = groupsOf(place.current);
    const tree = treeOf(place.current);
    if (groups === null || tree === null || typeof ResizeObserver === 'undefined') return undefined;
    const measure = (): void => {
      const { paddingTop, paddingBottom } = getComputedStyle(groups);
      const room = groups.clientHeight - parseFloat(paddingTop) - parseFloat(paddingBottom);
      const next = {
        px: Math.max(LEAST, tree.clientHeight),
        most: Math.max(LEAST, Math.floor(room) - OTHERS),
      };
      setNow((was) => (was.px === next.px && was.most === next.most ? was : next));
    };
    measure();
    const sizes = new ResizeObserver(measure);
    sizes.observe(groups);
    sizes.observe(tree);
    return () => {
      sizes.disconnect();
    };
  }, []);

  const held = (px: number): number => Math.round(Math.min(now.most, Math.max(LEAST, px)));
  const change = (next: number | null): void => {
    writeTreeMemory(safeStorage(), { height: next });
    onOwn(next);
  };
  const undrag = (): void => {
    const was = drag.current;
    drag.current = null;
    if (was !== null) onOwn(was.from);
  };
  /** Else there is nothing to change in this window, and no line. */
  const hasRoom = now.most > LEAST;
  // Gone in the middle of a drag, which ends with it.
  const gone = useRef(undrag);
  useEffect(() => {
    gone.current = undrag;
  });
  useEffect(
    () => () => {
      gone.current();
    },
    [hasRoom],
  );

  return (
    <>
      <span ref={place} hidden />
      {hasRoom && (
        <WidthEdge
          isHeight
          label={t('nav.boardsHeight')}
          value={own === null ? Math.min(now.px, now.most) : held(own)}
          min={LEAST}
          max={now.most}
          of={treeOf}
          onSwitch={() => {
            change(null);
          }}
          onDrag={(px) => {
            // With the usual height the whole menu may be scrolled; with one of their own the boards begin at its top.
            const above = own === null ? (groupsOf(place.current)?.scrollTop ?? 0) : 0;
            const to = held(px - above);
            drag.current = { to, from: drag.current === null ? own : drag.current.from };
            onOwn(to);
          }}
          onDrop={() => {
            const was = drag.current;
            drag.current = null;
            // Where the last move left it: the pointer itself is a little beside the edge.
            if (was !== null) change(was.to);
          }}
          onCancel={undrag}
          onKey={(px) => {
            change(held(px));
          }}
        />
      )}
    </>
  );
}

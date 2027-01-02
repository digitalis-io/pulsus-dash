/**
 * The lists at the left of a query page, as wide as the person wants: the edge can be dragged as that of the menu, and the
 * button in the first head, a double click on the edge or Enter show every name whole. While they are whole, the column gets
 * wider for longer names that come into sight, and never narrower by itself. The results keep half of the page.
 */
import { useEffect, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { t } from '../../../i18n/t';
import { cx } from '../../../kit/cx';
import { WidthEdge } from '../../../kit/WidthEdge';
import { clampWidth, shownWidth, WIDTH_MAX, WIDTH_MIN } from '../../../kit/widths';
import styles from './frame.module.css';
import {
  dragListsWidth,
  keepListsWidth,
  setListsWidth,
  switchNames,
  undragListsWidth,
  useListsWidth,
  widthOfLists,
} from './listsWidth';

export function ListsColumn(p: {
  readonly label: string;
  readonly children: ReactNode;
}): JSX.Element {
  const width = useListsWidth();
  const lists = useRef<HTMLElement>(null);
  const isWhole = width.fit !== null;
  const shown = shownWidth(width);
  /** Half of the page, which the style holds them to: the edge says so, and its keys begin there. */
  const [half, setHalf] = useState(WIDTH_MAX);
  const most = Math.max(WIDTH_MIN, Math.min(WIDTH_MAX, half));
  const held = (px: number) => clampWidth(Math.min(px, most));

  useLayoutEffect(() => {
    lists.current?.style.setProperty('--lists-width', String(shown));
  }, [shown]);

  useLayoutEffect(() => {
    const page = lists.current?.parentElement;
    if (page == null) return undefined;
    const measure = (): void => {
      // Nothing is laid out yet, or ever: then there is no such limit.
      if (page.clientWidth > 0) setHalf(Math.floor(page.clientWidth / 2));
    };
    measure();
    const sizes = new ResizeObserver(measure);
    sizes.observe(page);
    return () => {
      sizes.disconnect();
    };
  }, []);

  // Gone in the middle of a drag, which ends with it.
  useEffect(() => undragListsWidth, []);

  useEffect(() => {
    const el = lists.current;
    if (!isWhole || el === null) return undefined;
    let frame = 0;
    const grow = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const need = widthOfLists(el);
        if (need > shown) setListsWidth({ own: width.own, fit: need });
      });
    };
    grow();
    const rows = new MutationObserver(grow);
    rows.observe(el, { childList: true, subtree: true });
    return () => {
      cancelAnimationFrame(frame);
      rows.disconnect();
    };
  }, [isWhole, shown, width.own]);

  return (
    <aside ref={lists} className={cx(styles['left'])} aria-label={p.label}>
      {p.children}
      <WidthEdge
        isBeside
        label={t('explore.listsWidth')}
        value={Math.min(shown, most)}
        min={WIDTH_MIN}
        max={most}
        of={(e) => e.closest('aside')}
        onSwitch={() => {
          switchNames(lists.current);
        }}
        onDrag={(px) => {
          dragListsWidth({ own: held(px), fit: null });
        }}
        onDrop={(px) => {
          // Where the last move left it: the pointer itself is a little beside the edge.
          if (px !== null) keepListsWidth();
        }}
        onCancel={undragListsWidth}
        onKey={(px) => {
          setListsWidth({ own: held(px), fit: null });
        }}
      />
    </aside>
  );
}

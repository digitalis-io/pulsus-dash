/**
 * The lists at the left of a query page, as wide as the person wants: the edge can be dragged as that of the menu, and the
 * button in the first head, a double click on the edge or Enter show every name whole. While they are whole, the column gets
 * wider for longer names that come into sight, and never narrower by itself. The results keep half of the page.
 */
import { useEffect, useLayoutEffect, useRef, type JSX, type ReactNode } from 'react';
import { t } from '../../../i18n/t';
import { cx } from '../../../kit/cx';
import { WidthEdge } from '../../../kit/WidthEdge';
import { clampWidth, shownWidth, WIDTH_MAX, WIDTH_MIN } from '../../../kit/widths';
import styles from './frame.module.css';
import {
  forgetListsWidth,
  keepListsWidth,
  setListsWidth,
  switchNames,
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

  useLayoutEffect(() => {
    lists.current?.style.setProperty('--lists-width', String(shown));
  }, [shown]);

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
        value={shown}
        min={WIDTH_MIN}
        max={WIDTH_MAX}
        of={(e) => e.closest('aside')}
        onSwitch={() => {
          switchNames(lists.current);
        }}
        onDrag={(px) => {
          setListsWidth({ own: clampWidth(px), fit: null }, false);
        }}
        onDrop={(px) => {
          // Where the last move left it: the pointer itself is a little beside the edge.
          if (px !== null) keepListsWidth();
        }}
        onCancel={forgetListsWidth}
        onKey={(px) => {
          setListsWidth({ own: clampWidth(px), fit: null });
        }}
      />
    </aside>
  );
}

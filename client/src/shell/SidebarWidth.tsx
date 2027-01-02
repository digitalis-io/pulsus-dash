/**
 * The sidebar's width: its edge can be dragged (an APG window splitter: ←/→ by 8 px, with Shift by
 * 32 px, Home and End), and a button, a double click on the edge or Enter switch between the user's
 * own width and the one that shows every name whole. While names are whole, the sidebar widens for
 * the longer names of a folder that is opened; it never gets narrower by itself. Dragged to almost
 * nothing, it collapses.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { t } from '../i18n/start';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';
import { Icon } from '../kit/Icon';
import { Tooltip } from '../kit/Tooltip';
import { WidthEdge } from '../kit/WidthEdge';
import { safeStorage } from '../theme/theme';
import {
  clampWidth,
  COLLAPSE_BELOW,
  readSidebarWidth,
  shownWidth,
  switched,
  WIDTH_MAX,
  WIDTH_MIN,
  WIDTH_VAR,
  widthOfNames,
  writeSidebarWidth,
  type SidebarWidthState,
} from './sidebarWidth';
import styles from './Sidebar.module.css';

export function SidebarWidth({ onCollapse }: { onCollapse: () => void }) {
  const [width, setWidth] = useState(() => readSidebarWidth(safeStorage()));
  const place = useRef<HTMLSpanElement>(null);
  /** The width while the edge is dragged, and the one before. */
  const drag = useRef<{ readonly to: SidebarWidthState; readonly from: SidebarWidthState } | null>(
    null,
  );
  const shown = shownWidth(width);
  const fitting = width.fit !== null;

  const sidebar = (): Element | null => place.current?.closest('aside') ?? null;
  const shell = (): HTMLElement | null =>
    place.current?.closest<HTMLElement>('[data-sidebar]') ?? null;

  const change = (next: SidebarWidthState): void => {
    writeSidebarWidth(safeStorage(), next);
    setWidth(next);
  };
  const flip = (): void => {
    const el = sidebar();
    if (el !== null) change(switched(width, widthOfNames(el)));
  };

  useLayoutEffect(() => {
    shell()?.style.setProperty(WIDTH_VAR, String(shown));
  }, [shown]);

  useEffect(() => {
    const names = sidebar()?.querySelector('[data-sidebar-groups]') ?? null;
    if (!fitting || names === null) return undefined;
    let frame = 0;
    const grow = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const el = sidebar();
        if (el === null) return;
        const need = widthOfNames(el);
        setWidth((w) => {
          if (w.fit === null || need <= w.fit) return w;
          const next = { own: w.own, fit: need };
          writeSidebarWidth(safeStorage(), next);
          return next;
        });
      });
    };
    grow();
    const rows = new MutationObserver(grow);
    rows.observe(names, { childList: true, subtree: true });
    return () => {
      cancelAnimationFrame(frame);
      rows.disconnect();
    };
  }, [fitting]);

  const end = () => {
    const was = drag.current;
    drag.current = null;
    shell()?.removeAttribute('data-resizing');
    return was;
  };

  return (
    <>
      <span ref={place} hidden />
      <Tooltip label={t('nav.fitNames')}>
        <Button
          variant="ghost"
          className={cx(styles['fit'])}
          aria-label={t('nav.fitNames')}
          aria-pressed={fitting}
          onPress={flip}
        >
          <Icon name="move-horizontal" />
        </Button>
      </Tooltip>
      <WidthEdge
        label={t('nav.width')}
        value={shown}
        min={WIDTH_MIN}
        max={WIDTH_MAX}
        of={(e) => e.closest('aside')}
        onSwitch={flip}
        onDrag={(px) => {
          if (drag.current === null) shell()?.setAttribute('data-resizing', '');
          const to = { own: clampWidth(px), fit: null };
          drag.current = { to, from: drag.current?.from ?? width };
          setWidth(to);
        }}
        onDrop={(px) => {
          const was = end();
          if (px === null || was === null) return;
          if (px < COLLAPSE_BELOW) {
            // The width from before the drag is there again when it expands.
            onCollapse();
            return;
          }
          writeSidebarWidth(safeStorage(), was.to);
        }}
        onCancel={() => {
          const was = end();
          if (was !== null) setWidth(was.from);
        }}
        onKey={(px) => {
          change({ own: clampWidth(px), fit: null });
        }}
      />
    </>
  );
}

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

const STEP = 8;
const LONG_STEP = 32;

export function SidebarWidth({ onCollapse }: { onCollapse: () => void }) {
  const [width, setWidth] = useState(() => readSidebarWidth(safeStorage()));
  const edge = useRef<HTMLDivElement>(null);
  /** While the edge is dragged: the pointer's distance from it, and the width once it moved. */
  const grab = useRef<{ readonly off: number; to: SidebarWidthState | null } | null>(null);
  const shown = shownWidth(width);
  const fitting = width.fit !== null;

  const sidebar = (): Element | null => edge.current?.closest('aside') ?? null;
  const shell = (): HTMLElement | null =>
    edge.current?.closest<HTMLElement>('[data-sidebar]') ?? null;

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

  const end = (): void => {
    grab.current = null;
    shell()?.removeAttribute('data-resizing');
  };

  return (
    <>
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
      {/* A window splitter is focusable (APG): its keys move it. */}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
      <div
        ref={edge}
        role="separator"
        aria-orientation="vertical"
        aria-label={t('nav.width')}
        aria-valuenow={shown}
        aria-valuemin={WIDTH_MIN}
        aria-valuemax={WIDTH_MAX}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        className={cx(styles['edge'])}
        onDoubleClick={flip}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          grab.current = {
            off: e.currentTarget.getBoundingClientRect().right - e.clientX,
            to: null,
          };
        }}
        onPointerMove={(e) => {
          const g = grab.current;
          if (g === null) return;
          const left = sidebar()?.getBoundingClientRect().left ?? 0;
          const px = clampWidth(e.clientX + g.off - left);
          if (g.to === null && px === shown) return;
          if (g.to === null) shell()?.setAttribute('data-resizing', '');
          g.to = { own: px, fit: null };
          setWidth(g.to);
        }}
        onPointerUp={(e) => {
          const g = grab.current;
          end();
          if (g === null || g.to === null) return;
          const left = sidebar()?.getBoundingClientRect().left ?? 0;
          if (e.clientX - left < COLLAPSE_BELOW) {
            // The width from before the drag is there again when it expands.
            onCollapse();
            return;
          }
          writeSidebarWidth(safeStorage(), g.to);
        }}
        onPointerCancel={() => {
          end();
          setWidth(readSidebarWidth(safeStorage()));
        }}
        onKeyDown={(e) => {
          const step = e.shiftKey ? LONG_STEP : STEP;
          const to =
            e.key === 'ArrowRight'
              ? shown + step
              : e.key === 'ArrowLeft'
                ? shown - step
                : e.key === 'Home'
                  ? WIDTH_MIN
                  : e.key === 'End'
                    ? WIDTH_MAX
                    : null;
          if (to === null && e.key !== 'Enter') return;
          e.preventDefault();
          e.stopPropagation();
          if (to === null) flip();
          else change({ own: clampWidth(to), fit: null });
        }}
      />
    </>
  );
}

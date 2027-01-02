import {
  Popover as AriaPopover,
  type PopoverProps as AriaPopoverProps,
} from 'react-aria-components';
import { space } from '../styles/measures';
import styles from './Popover.module.css';
import { cx } from './cx';
import { lastZoomOrigin, placeZoom, zoomRect } from './zoomOrigin';

export interface PopoverProps extends Omit<AriaPopoverProps, 'className' | 'offset'> {
  className?: string;
  /**
   * The accent's wash at the top (owner decision 2026-12-01): for a popover that is a small
   * dialog or menu with a header (time, refresh, share, the user menu), not for a list.
   */
  wash?: boolean;
}

/**
 * Zooms the popover open from the element pressed to open it (#282, `zoomOrigin`), and back into
 * it on close. The start is measured once React Aria has placed the popover: it mounts unplaced
 * (at the top left of the viewport) and marks it `data-entering` in the commit after its layout
 * effect places it. A start measured at mount is off by the whole placement, so the first frames
 * of the zoom would sit far off screen and widen the page (a scrollbar, in Firefox and Safari).
 * The observer's callback runs after that commit and before the frame is drawn. While it zooms,
 * the popover takes no pointer input (`Popover.module.css`).
 */
function zoomFromPress(el: HTMLElement | null): void {
  if (el === null) return;
  const o = lastZoomOrigin();
  const place = (): boolean => {
    if (!el.hasAttribute('data-entering')) return false;
    placeZoom(el, zoomRect(o));
    return true;
  };
  if (place()) return;
  const watch = new MutationObserver(() => {
    if (place()) watch.disconnect();
  });
  watch.observe(el, { attributes: true, attributeFilter: ['data-entering'] });
}

export function Popover({ className, wash = false, ...props }: PopoverProps) {
  return (
    <AriaPopover
      ref={zoomFromPress}
      offset={space['1']}
      containerPadding={space['3']}
      {...props}
      className={cx(styles['popover'], wash ? styles['wash'] : undefined, className)}
    />
  );
}

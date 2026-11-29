import {
  Popover as AriaPopover,
  type PopoverProps as AriaPopoverProps,
} from 'react-aria-components';
import { space } from '../styles/tokens';
import styles from './Popover.module.css';
import { cx } from './cx';
import { lastZoomOrigin, placeZoom, zoomRect } from './zoomOrigin';

export interface PopoverProps extends Omit<AriaPopoverProps, 'className' | 'offset'> {
  className?: string;
}

/**
 * Zooms the popover open from the element pressed to open it (#282, `zoomOrigin`), and back into
 * it on close. The start is measured once React Aria has placed the popover: it mounts unplaced
 * (at the top left of the viewport) and marks it `data-entering` in the commit after its layout
 * effect places it. A start measured at mount is off by the whole placement, so the first frames
 * of the zoom would sit far off screen and widen the page; where scrollbars take space (Firefox,
 * Safari) that moves the trigger, re-places the popover and can close it on the scroll. The
 * observer's callback runs after that commit and before the frame is drawn.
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

export function Popover({ className, ...props }: PopoverProps) {
  return (
    <AriaPopover
      ref={zoomFromPress}
      offset={space['1']}
      containerPadding={space['3']}
      {...props}
      className={cx(styles['popover'], className)}
    />
  );
}

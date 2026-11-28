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
 * it on close. React Aria places the popover in a layout effect after it mounts, so the start is
 * set again on the next frame (the first frames are transparent).
 */
function zoomFromPress(el: HTMLElement | null): void {
  if (el === null) return;
  const o = lastZoomOrigin();
  placeZoom(el, zoomRect(o));
  requestAnimationFrame(() => {
    if (el.isConnected) placeZoom(el, zoomRect(o));
  });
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
